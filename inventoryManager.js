// inventoryManager.js
import EventEmitter from "events";
import fs from "fs/promises";
import path from "path";

export class AppError extends Error {
  constructor(message, status = 400, code = "APP_ERROR") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class InventoryManager extends EventEmitter {
  /**
   * @param {Pool} dbPool - mysql2/promise pool
   * @param {Object} opts
   *   opts.logFile - path to log file
   */
  constructor(dbPool, opts = {}) {
    super();
    this.db = dbPool;
    this.logFile = opts.logFile || path.join(process.cwd(), "inventory.log");
  }

  async _log(entry) {
    const line = `[${new Date().toISOString()}] ${entry}\n`;
    try {
      await fs.appendFile(this.logFile, line);
    } catch (err) {
      // ignore logging errors
      console.error("Logging failed", err);
    }
  }

  async addProduct(
    productId,
    name,
    price,
    stock = 0,
    category = null,
    min_stock = 0
  ) {
    if (stock < 0)
      throw new AppError("Stock tidak boleh negatif", 400, "NEGATIVE_STOCK");
    const sql = `INSERT INTO products (id,name,price,stock,category,min_stock) VALUES (?,?,?,?,?,?)`;
    try {
      await this.db.execute(sql, [
        productId,
        name,
        price,
        stock,
        category,
        min_stock,
      ]);
      await this._log(
        `ADD_PRODUCT ${productId} ${name} price:${price} stock:${stock}`
      );
      return { id: productId, name, price, stock, category, min_stock };
    } catch (err) {
      if (err && err.code === "ER_DUP_ENTRY")
        throw new AppError("Product id sudah ada", 409, "DUPLICATE_PRODUCT");
      throw err;
    }
  }

  /**
   * updateStock - menambah atau mengurangi stock
   * transactionType: 'in' (purchase) or 'out' (sale)
   */
  async updateStock(productId, quantity, transactionType) {
    if (!["in", "out"].includes(transactionType))
      throw new AppError("transactionType harus in atau out", 400);
    if (quantity <= 0) throw new AppError("Quantity harus lebih dari 0", 400);

    const conn = await this.db.getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = await conn.execute(
        `SELECT stock, min_stock FROM products WHERE id = ? FOR UPDATE`,
        [productId]
      );
      if (rows.length === 0) throw new AppError("Produk tidak ditemukan", 404);

      let { stock, min_stock } = rows[0];
      let newStock =
        transactionType === "in" ? stock + quantity : stock - quantity;

      if (newStock < 0) {
        throw new AppError(
          "Stok tidak boleh menjadi negatif",
          400,
          "NEGATIVE_RESULT"
        );
      }

      await conn.execute(`UPDATE products SET stock = ? WHERE id = ?`, [
        newStock,
        productId,
      ]);
      await conn.commit();

      await this._log(
        `UPDATE_STOCK ${productId} ${transactionType} ${quantity} -> ${newStock}`
      );

      // emit lowStock if below or equal min_stock
      if (min_stock !== null && newStock <= min_stock) {
        this.emit("lowStock", { productId, newStock, min_stock });
      }

      return { productId, oldStock: stock, newStock };
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * createTransaction - mencatat transaksi baru
   * type: 'purchase' atau 'sale'
   */
  async createTransaction(
    transactionId,
    productId,
    quantity,
    type,
    customerId = null
  ) {
    if (!["purchase", "sale"].includes(type))
      throw new AppError("Tipe transaksi harus purchase atau sale", 400);
    if (quantity <= 0) throw new AppError("Quantity harus > 0", 400);

    const conn = await this.db.getConnection();
    try {
      await conn.beginTransaction();

      const [prows] = await conn.execute(
        `SELECT stock, min_stock FROM products WHERE id = ? FOR UPDATE`,
        [productId]
      );
      if (prows.length === 0) throw new AppError("Produk tidak ditemukan", 404);

      const { stock, min_stock } = prows[0];
      const delta = type === "purchase" ? quantity : -quantity;
      const newStock = stock + delta;
      if (newStock < 0)
        throw new AppError(
          "Stok tidak cukup untuk transaksi ini",
          400,
          "INSUFFICIENT_STOCK"
        );

      await conn.execute(
        `INSERT INTO transactions (id,product_id,quantity,type,customer_id) VALUES (?,?,?,?,?)`,
        [transactionId, productId, quantity, type, customerId]
      );
      await conn.execute(`UPDATE products SET stock = ? WHERE id = ?`, [
        newStock,
        productId,
      ]);

      await conn.commit();

      await this._log(
        `TRANSACTION ${transactionId} ${type} ${productId} qty:${quantity} -> stock:${newStock}`
      );

      if (min_stock !== null && newStock <= min_stock) {
        this.emit("lowStock", {
          productId,
          newStock,
          min_stock,
          transactionId,
        });
      }

      return { transactionId, productId, quantity, type, newStock };
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }

  async getProductsByCategory(category, page = 1, perPage = 10) {
    const offset = (page - 1) * perPage;
    const [rows] = await this.db.execute(
      `SELECT * FROM products WHERE category = ? ORDER BY name LIMIT ? OFFSET ?`,
      [category, Number(perPage), Number(offset)]
    );
    return rows;
  }

  async getProducts({
    page = 1,
    perPage = 10,
    q = null,
    category = null,
  } = {}) {
    const offset = (page - 1) * perPage;
    const params = [];
    let where = "";
    if (q) {
      where += ` AND (name LIKE ? OR id LIKE ?) `;
      params.push(`%${q}%`, `%${q}%`);
    }
    if (category) {
      where += ` AND category = ? `;
      params.push(category);
    }
    const sql = `SELECT SQL_CALC_FOUND_ROWS * FROM products WHERE 1=1 ${where} ORDER BY name LIMIT ? OFFSET ?`;
    params.push(Number(perPage), Number(offset));
    const [rows] = await this.db.execute(sql, params);
    const [[{ "FOUND_ROWS()": total }]] = await this.db.execute(
      `SELECT FOUND_ROWS()`
    );
    return {
      rows,
      meta: {
        page: Number(page),
        perPage: Number(perPage),
        total: Number(total),
      },
    };
  }

  async getInventoryValue() {
    const [rows] = await this.db.execute(
      `SELECT SUM(price * stock) AS value FROM products`
    );
    return rows[0].value || 0;
  }

  async getProductHistory(productId) {
    const [rows] = await this.db.execute(
      `SELECT * FROM transactions WHERE product_id = ? ORDER BY created_at DESC`,
      [productId]
    );
    return rows;
  }

  async updateProduct(productId, data = {}) {
    // allowed fields: name, price, stock, category, min_stock
    const allowed = ["name", "price", "stock", "category", "min_stock"];
    const sets = [];
    const params = [];
    for (const k of allowed) {
      if (k in data) {
        if (k === "stock" && data.stock < 0)
          throw new AppError("Stock tidak boleh negatif", 400);
        sets.push(`${k} = ?`);
        params.push(data[k]);
      }
    }
    if (sets.length === 0)
      throw new AppError("Tidak ada field untuk diupdate", 400);
    params.push(productId);
    const sql = `UPDATE products SET ${sets.join(", ")} WHERE id = ?`;
    const [res] = await this.db.execute(sql, params);
    await this._log(
      `UPDATE_PRODUCT ${productId} fields:${Object.keys(data).join(",")}`
    );
    return res;
  }

  async getLowStock(threshold = 5) {
    const [rows] = await this.db.execute(
      `SELECT * FROM products WHERE stock <= ? ORDER BY stock ASC`,
      [threshold]
    );
    return rows;
  }
  /**
   * Get sales per month between optional startDate and endDate
   * startDate/endDate format: 'YYYY-MM-DD' (inclusive)
   */
  async getSalesPerMonth(year = null) {
    const chartYear = year || new Date().getFullYear();
    const params = [chartYear];

    const sql = `
    SELECT
      MONTH(t.created_at) AS month,
      SUM(t.quantity * p.price) AS total_value,
      SUM(t.quantity) AS total_qty
    FROM transactions t
    JOIN products p ON p.id = t.product_id
    WHERE t.type = 'sale' AND YEAR(t.created_at) = ?
    GROUP BY MONTH(t.created_at)
    ORDER BY MONTH(t.created_at);
  `;

    const [rows] = await this.db.execute(sql, params);

    const monthNames = [
      "Januari",
      "Februari",
      "Maret",
      "April",
      "Mei",
      "Juni",
      "Juli",
      "Agustus",
      "September",
      "Oktober",
      "November",
      "Desember",
    ];

    const result = [];
    for (let m = 1; m <= 12; m++) {
      const found = rows.find((r) => r.month === m);
      result.push({
        month: m,
        period: `${monthNames[m - 1]} ${chartYear}`,
        total_value: found ? Number(found.total_value) : 0,
        total_qty: found ? Number(found.total_qty) : 0,
      });
    }

    return result;
  }

  /**
   * Get sales per category between optional dates
   */
  async getSalesPerCategory(startDate = null, endDate = null) {
    const params = [];
    let where = "WHERE t.type = 'sale'";

    if (startDate) {
      where += " AND DATE(t.created_at) >= ?";
      params.push(startDate);
    }
    if (endDate) {
      where += " AND DATE(t.created_at) <= ?";
      params.push(endDate);
    }

    const sql = `
      SELECT
        p.category,
        SUM(t.quantity * p.price) AS total_value,
        SUM(t.quantity) AS total_qty
      FROM transactions t
      JOIN products p ON p.id = t.product_id
      ${where}
      GROUP BY p.category
      ORDER BY total_value DESC;
    `;
    const [rows] = await this.db.execute(sql, params);
    return rows;
  }

  /**
   * Get top products by sales value (limit) between optional dates
   */
  async getTopProducts(limit = 10, startDate = null, endDate = null) {
    const params = [];
    let where = "WHERE t.type = 'sale'";

    if (startDate) {
      where += " AND DATE(t.created_at) >= ?";
      params.push(startDate);
    }
    if (endDate) {
      where += " AND DATE(t.created_at) <= ?";
      params.push(endDate);
    }

    const sql = `
      SELECT
        p.id AS product_id,
        p.name,
        p.category,
        SUM(t.quantity * p.price) AS total_value,
        SUM(t.quantity) AS total_qty
      FROM transactions t
      JOIN products p ON p.id = t.product_id
      ${where}
      GROUP BY p.id, p.name, p.category
      ORDER BY total_value DESC
      LIMIT ?
    `;
    params.push(Number(limit));
    const [rows] = await this.db.execute(sql, params);
    return rows;
  }
  async getSalesPerProduct(startDate = null, endDate = null) {
    const params = [];
    let joinConditions = "t.product_id = p.id AND t.type = 'sale'";

    if (startDate) {
      joinConditions += " AND DATE(t.created_at) >= ?";
      params.push(startDate);
    }
    if (endDate) {
      joinConditions += " AND DATE(t.created_at) <= ?";
      params.push(endDate);
    }

    const sql = `
    SELECT
      p.id AS product_id,
      p.name,
      p.category,
      IFNULL(SUM(t.quantity * p.price), 0) AS total_value,
      IFNULL(SUM(t.quantity), 0) AS total_qty
    FROM products p
    LEFT JOIN transactions t
      ON ${joinConditions}
    GROUP BY p.id, p.name, p.category
    ORDER BY total_value DESC
  `;

    const [rows] = await this.db.execute(sql, params);
    return rows;
  }
}
