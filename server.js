// server.js
import http from "http";
import { createPool } from "mysql2/promise";
import { InventoryManager, AppError } from "./inventoryManager.js";
import { randomUUID } from "crypto";
import url from "url";
import { fileURLToPath } from "url";
import path from "path";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// konfigurasi DB - sesuaikan dengan environmentmu
const pool = createPool({
  host: "localhost",
  user: "root",
  password: "", // isi sesuai
  database: "inventory_db",
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
});

const manager = new InventoryManager(pool, {
  logFile: path.join(__dirname, "inventory.log"),
});

// contoh handler notifikasi stok rendah
manager.on("lowStock", ({ productId, newStock, min_stock, transactionId }) => {
  console.warn(
    `NOTIF: Produk ${productId} stok rendah: ${newStock} <= ${min_stock} (trx: ${
      transactionId || "-"
    })`
  );
  // kamu bisa tambahkan email/sms atau integrasi lain di sini
});

function parseJSONBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (err) {
        reject(new AppError("Invalid JSON body", 400));
      }
    });
    req.on("error", (err) => reject(err));
  });
}

function sendJSON(res, status, payload) {
  const data = JSON.stringify(payload);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(data);
}

const server = http.createServer(async (req, res) => {
  try {
    res.setHeader("Access-Control-Allow-Origin", "*"); // boleh diganti domain tertentu
    res.setHeader(
      "Access-Control-Allow-Methods",
      "GET, POST, PUT, DELETE, OPTIONS"
    );
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization"
    );

    // 2️⃣ Tangani preflight OPTIONS
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const parsed = url.parse(req.url, true);
    const { pathname, query } = parsed;

    // Routing sederhana
    if (req.method === "POST" && pathname === "/products") {
      const body = await parseJSONBody(req);
      const {
        id,
        name,
        price,
        stock = 0,
        category = null,
        min_stock = 0,
      } = body;
      if (!id || !name || price == null)
        throw new AppError("id, name, price wajib diisi", 400);
      const created = await manager.addProduct(
        id,
        name,
        Number(price),
        Number(stock),
        category,
        Number(min_stock)
      );
      return sendJSON(res, 201, { success: true, product: created });
    }

    if (req.method === "GET" && pathname === "/products") {
      const page = Number(query.page || 1);
      const perPage = Number(query.perPage || 10);
      const q = query.q || null;
      const category = query.category || null;
      const result = await manager.getProducts({ page, perPage, q, category });
      return sendJSON(res, 200, { success: true, ...result });
    }

    // PUT /products/:id
    if (req.method === "PUT" && pathname.startsWith("/products/")) {
      const productId = pathname.split("/")[2];
      const body = await parseJSONBody(req);
      await manager.updateProduct(productId, body);
      return sendJSON(res, 200, {
        success: true,
        message: "Produk diperbarui",
      });
    }

    // POST /transactions
    if (req.method === "POST" && pathname === "/transactions") {
      const body = await parseJSONBody(req);
      const { id, product_id, quantity, type, customer_id } = body;
      if (!id || !product_id || !quantity || !type)
        throw new AppError("id, product_id, quantity, type wajib", 400);
      const result = await manager.createTransaction(
        id,
        product_id,
        Number(quantity),
        type,
        customer_id || null
      );
      return sendJSON(res, 201, { success: true, transaction: result });
    }

    // GET /reports/inventory
    if (req.method === "GET" && pathname === "/reports/inventory") {
      const value = await manager.getInventoryValue();
      return sendJSON(res, 200, {
        success: true,
        inventoryValue: Number(value),
      });
    }

    // GET /reports/low-stock?threshold=5
    if (req.method === "GET" && pathname === "/reports/low-stock") {
      const threshold = Number(query.threshold || 5);
      const rows = await manager.getLowStock(threshold);
      return sendJSON(res, 200, { success: true, items: rows });
    }

    // PUT /stock/:id?action=in|out&qty=10  (alternatif)
    if (req.method === "PUT" && pathname.startsWith("/stock/")) {
      const productId = pathname.split("/")[2];
      const action = query.action; // 'in' or 'out'
      const qty = Number(query.qty || 0);
      if (!action || !["in", "out"].includes(action) || qty <= 0)
        throw new AppError("Query action=in|out dan qty>0 diperlukan", 400);
      const r = await manager.updateStock(productId, qty, action);
      return sendJSON(res, 200, { success: true, result: r });
    }
    // GET /reports/sales-per-month?start=YYYY-MM-DD&end=YYYY-MM-DD
    if (req.method === "GET" && pathname === "/reports/sales-per-month") {
      const year = query.year || null;
      const rows = await manager.getSalesPerMonth(year);
      return sendJSON(res, 200, { success: true, data: rows });
    }

    // GET /reports/sales-per-category?start=...&end=...
    if (req.method === "GET" && pathname === "/reports/sales-per-category") {
      const start = query.startDate || null;
      const end = query.endDate || null;
      const rows = await manager.getSalesPerCategory(start, end);
      return sendJSON(res, 200, { success: true, data: rows });
    }

    // GET /reports/top-products?start=...&end=...&limit=10
    if (req.method === "GET" && pathname === "/reports/top-products") {
      const start = query.startDate || null;
      const end = query.endDate || null;
      const limit = Number(query.limit || 10);
      const rows = await manager.getTopProducts(limit, start, end);
      return sendJSON(res, 200, { success: true, data: rows });
    } // GET /reports/sales-per-product?start=YYYY-MM-DD&end=YYYY-MM-DD
    if (req.method === "GET" && pathname === "/reports/sales-per-product") {
      const start = query.startDate || null;
      const end = query.endDate || null;
      const rows = await manager.getSalesPerProduct(start, end);
      return sendJSON(res, 200, { success: true, data: rows });
    }

    // default not found
    sendJSON(res, 404, { success: false, message: "Endpoint tidak ditemukan" });
  } catch (err) {
    const timestamp = new Date().toISOString();
    console.error(`[${timestamp}] ❌ ERROR:`, err); // log lengkap di terminal

    if (err instanceof AppError) {
      sendJSON(res, err.status || 400, {
        success: false,
        message: err.message,
        code: err.code || null,
      });
    } else {
      // tambahkan message dan stack untuk debugging
      sendJSON(res, 500, {
        success: false,
        message: err.message || "Internal server error",
        stack: err.stack,
      });
    }
  }


});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server berjalan di http://localhost:${PORT}`);
});
