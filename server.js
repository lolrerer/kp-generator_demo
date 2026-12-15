import express from "express";
import cors from "cors";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import axios from "axios";
import { imageSize } from "image-size";
import Docxtemplater from "docxtemplater";
import PizZip from "pizzip";
import ImageModule from "docxtemplater-image-module-free";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";

console.log("✅ UHODA server is running");

const app = express();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---------------------------------------------------------------------
// CONFIG (змінні оточення)
// ---------------------------------------------------------------------
const JWT_SECRET = process.env.JWT_SECRET; // довга випадкова рядок 32+ символи
const BACKEND_PUBLIC_URL = process.env.BACKEND_PUBLIC_URL || "http://localhost:3001";
const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:5500";
const REQUIRE_VERIFY = process.env.REQUIRE_EMAIL_VERIFY !== "false";

if (!JWT_SECRET) {
  console.error("❌ Задай JWT_SECRET у змінних оточення");
  process.exit(1);
}

// CORS: у заголовку Origin браузер надсилає адресу без "/" в кінці та без шляху,
// тому беремо з FRONTEND_URL лише origin (інакше слеш у кінці ламає всі запити).
let corsOrigin = true;
if (process.env.FRONTEND_URL) {
  try {
    corsOrigin = new URL(process.env.FRONTEND_URL).origin;
  } catch {
    console.error("❌ FRONTEND_URL має бути повною адресою, наприклад https://site.vercel.app");
    process.exit(1);
  }
}
app.use(cors({ origin: corsOrigin }));
app.use(express.json({ limit: "20mb" }));

const TEMPLATE_PATH = path.join(__dirname, "templates", "template.docx");

// ---------------------------------------------------------------------
// USERS STORAGE (users.json)
// УВАГА: на безкоштовному Render файли стираються при перезапуску.
// Для реальної роботи заміни loadUsers/saveUsers на БД.
// ---------------------------------------------------------------------
const USERS_FILE = path.join(__dirname, "users.json");

function loadUsers() {
  try {
    return JSON.parse(fs.readFileSync(USERS_FILE, "utf8"));
  } catch {
    return [];
  }
}

function saveUsers(users) {
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
}

function findUserByEmail(email) {
  return loadUsers().find((u) => u.email === email);
}

// Відправка пошти через HTTP API Brevo (працює на безкоштовному Render,
// бо йде через HTTPS, а не через SMTP-порти, які Render блокує).
const BREVO_API_KEY = process.env.BREVO_API_KEY;
const MAIL_FROM_EMAIL = process.env.MAIL_FROM_EMAIL; // має бути підтверджений у Brevo
const MAIL_FROM_NAME = process.env.MAIL_FROM_NAME || "UHODA";

const mailer = {
  async sendMail({ to, subject, html }) {
    if (!BREVO_API_KEY || !MAIL_FROM_EMAIL) {
      throw new Error("BREVO_API_KEY або MAIL_FROM_EMAIL не задані");
    }
    const resp = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "api-key": BREVO_API_KEY,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        sender: { name: MAIL_FROM_NAME, email: MAIL_FROM_EMAIL },
        to: [{ email: to }],
        subject,
        htmlContent: html,
      }),
    });
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`Brevo ${resp.status}: ${text}`);
    }
  },
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const escapeHtml = (str) =>
  String(str).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Лист «реєстрацію підтверджено» (помилка відправки йде лише в лог, не ламає відповідь)
function sendWelcomeEmail(email) {
  return mailer
    .sendMail({
      to: email,
      subject: "Реєстрацію підтверджено — UHODA",
      html: `<p>Вітаємо! Ваш акаунт UHODA активовано.</p>
             <p><b>Логін:</b> ${escapeHtml(email)}<br>
             <b>Пароль:</b> той, який ви вказали під час реєстрації.</p>
             <p>З міркувань безпеки пароль ніде не зберігається у відкритому вигляді
             і не надсилається поштою. Якщо ви його забули — натисніть
             «Забули пароль?» на сторінці входу.</p>
             <p><a href="${FRONTEND_URL}">Перейти до входу</a></p>`,
    })
    .catch((e) => console.error("WELCOME MAIL ERROR:", e));
}

// ---------------------------------------------------------------------
// AUTH ROUTES
// ---------------------------------------------------------------------

// Реєстрація
app.post("/register", async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");

    if (!EMAIL_RE.test(email))
      return res.status(400).json({ success: false, message: "Невірний email" });
    if (password.length < 8)
      return res.status(400).json({ success: false, message: "Пароль мінімум 8 символів" });
    if (findUserByEmail(email))
      return res.status(409).json({ success: false, message: "Такий email вже зареєстрований" });

    const passwordHash = await bcrypt.hash(password, 10);
    const verifyToken = crypto.randomBytes(32).toString("hex");

    const users = loadUsers();
    users.push({
      id: crypto.randomUUID(),
      email,
      passwordHash,
      verified: !REQUIRE_VERIFY,
      verifyToken: REQUIRE_VERIFY ? verifyToken : null,
      createdAt: new Date().toISOString(),
    });
    saveUsers(users);

    if (REQUIRE_VERIFY) {
      const link = `${BACKEND_PUBLIC_URL}/verify?token=${verifyToken}`;
      try {
        await mailer.sendMail({
          from: process.env.SMTP_FROM || process.env.SMTP_USER,
          to: email,
          subject: "Підтвердіть email — UHODA",
          html: `<p>Вітаємо!</p>
                 <p>Щоб активувати акаунт, натисніть:
                 <a href="${link}">Підтвердити email</a></p>`,
        });
      } catch (mailErr) {
        console.error("MAIL ERROR:", mailErr);
        // якщо лист не пішов — видаляємо користувача, щоб можна було спробувати знову
        saveUsers(loadUsers().filter((u) => u.email !== email));
        return res
          .status(500)
          .json({ success: false, message: "Не вдалося надіслати лист. Перевірте email або спробуйте пізніше" });
      }
      return res.json({ success: true, message: "Лист для підтвердження надіслано на пошту" });
    }

    sendWelcomeEmail(email);
    res.json({ success: true, message: "Реєстрація успішна. Тепер увійдіть." });
  } catch (err) {
    console.error("REGISTER ERROR:", err);
    res.status(500).json({ success: false, message: "Помилка сервера" });
  }
});

// Підтвердження email (посилання з листа)
app.get("/verify", (req, res) => {
  const token = String(req.query.token || "");
  const users = loadUsers();
  const user = users.find((u) => u.verifyToken && u.verifyToken === token);
  if (!user) return res.status(400).send("Недійсне або застаріле посилання");
  user.verified = true;
  user.verifyToken = null;
  saveUsers(users);

  sendWelcomeEmail(user.email);

  res.redirect(`${FRONTEND_URL}?verified=1`);
});

// Вхід
app.post("/login", async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");

    const user = findUserByEmail(email);
    const ok = user && (await bcrypt.compare(password, user.passwordHash));
    if (!ok)
      return res.status(401).json({ success: false, message: "Невірний email або пароль" });

    if (!user.verified)
      return res
        .status(403)
        .json({ success: false, message: "Спочатку підтвердіть email (перевірте пошту)" });

    const token = jwt.sign({ sub: user.id, email: user.email }, JWT_SECRET, { expiresIn: "7d" });
    res.json({ success: true, token, email: user.email });
  } catch (err) {
    console.error("LOGIN ERROR:", err);
    res.status(500).json({ success: false, message: "Помилка сервера" });
  }
});

// ---------------------------------------------------------------------
// ЗАБУЛИ ПАРОЛЬ
// ---------------------------------------------------------------------
const sha256 = (str) => crypto.createHash("sha256").update(str).digest("hex");
const RESET_TTL_MS = 60 * 60 * 1000;     // посилання живе 1 годину
const RESET_COOLDOWN_MS = 60 * 1000;     // не частіше ніж раз на хвилину

// Крок 1: користувач вводить email -> отримує лист із посиланням
app.post("/forgot-password", async (req, res) => {
  // однакова відповідь, щоб не розкривати, чи існує такий email
  const genericOk = {
    success: true,
    message: "Якщо такий email зареєстрований, ми надіслали лист із посиланням для скидання пароля",
  };

  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    if (!EMAIL_RE.test(email))
      return res.status(400).json({ success: false, message: "Невірний email" });

    const users = loadUsers();
    const user = users.find((u) => u.email === email);
    if (!user) return res.json(genericOk);

    if (user.resetRequestedAt && Date.now() - user.resetRequestedAt < RESET_COOLDOWN_MS)
      return res.json(genericOk);

    const token = crypto.randomBytes(32).toString("hex");
    user.resetTokenHash = sha256(token);   // у файлі зберігаємо лише хеш токена
    user.resetExpires = Date.now() + RESET_TTL_MS;
    user.resetRequestedAt = Date.now();
    saveUsers(users);

    const link = new URL(FRONTEND_URL);
    link.searchParams.set("reset", token);

    if (!REQUIRE_VERIFY) console.log("🔑 Reset link (test mode):", link.toString());

    try {
      await mailer.sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER,
        to: email,
        subject: "Скидання пароля — UHODA",
        html: `<p>Ви запросили скидання пароля.</p>
               <p><a href="${link.toString()}">Встановити новий пароль</a></p>
               <p>Посилання діє 1 годину. Якщо це були не ви — просто ігноруйте цей лист.</p>`,
      });
    } catch (mailErr) {
      console.error("RESET MAIL ERROR:", mailErr);
    }

    res.json(genericOk);
  } catch (err) {
    console.error("FORGOT ERROR:", err);
    res.status(500).json({ success: false, message: "Помилка сервера" });
  }
});

// Крок 2: користувач переходить за посиланням і задає новий пароль
app.post("/reset-password", async (req, res) => {
  try {
    const token = String(req.body.token || "");
    const password = String(req.body.password || "");

    if (!token)
      return res.status(400).json({ success: false, message: "Недійсне посилання" });
    if (password.length < 8)
      return res.status(400).json({ success: false, message: "Пароль мінімум 8 символів" });

    const passwordHash = await bcrypt.hash(password, 10);

    const users = loadUsers();
    const tokenHash = sha256(token);
    const user = users.find((u) => u.resetTokenHash && u.resetTokenHash === tokenHash);

    if (!user || !user.resetExpires || user.resetExpires < Date.now())
      return res
        .status(400)
        .json({ success: false, message: "Посилання недійсне або застаріле. Запросіть нове." });

    user.passwordHash = passwordHash;
    user.resetTokenHash = null;
    user.resetExpires = null;
    // користувач підтвердив володіння поштою, отримавши лист
    user.verified = true;
    user.verifyToken = null;
    saveUsers(users);

    res.json({ success: true, message: "Пароль змінено. Тепер увійдіть із новим паролем." });
  } catch (err) {
    console.error("RESET ERROR:", err);
    res.status(500).json({ success: false, message: "Помилка сервера" });
  }
});

// Middleware захисту
function requireAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: "Unauthorized" });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: "Token invalid or expired" });
  }
}

// ---------------------------------------------------------------------
// HELPERS
// ---------------------------------------------------------------------
function clean(value) {
  if (value === undefined || value === null || value === "undefined") return "";
  return String(value).trim();
}

function parsePrice(value) {
  return Number(String(value || "0").replace(/[^\d.,]/g, "").replace(",", ".")) || 0;
}

function normalizeDiscount(value) {
  const discount = Number(String(value).replace(",", ".")) || 0;
  return Math.min(100, Math.max(0, discount));
}

function getDiscountedPrice(price, discount) {
  return price - (price * discount) / 100;
}

function normalizeTemplateXml(zip) {
  let xml = zip.file("word/document.xml").asText();

  if (xml.includes("{photo}") && !xml.includes("{%photo}")) {
    xml = xml.replaceAll("{photo}", "{%photo}");
  }

  zip.file("word/document.xml", xml);
  return zip;
}

function loadTemplateZip() {
  const content = fs.readFileSync(TEMPLATE_PATH, "binary");
  const zip = new PizZip(content);
  return normalizeTemplateXml(zip);
}

async function fetchImageBuffer(url) {
  const fixedUrl = url.replace("/upload/", "/upload/f_png/");
  const res = await axios.get(fixedUrl, {
    responseType: "arraybuffer",
    timeout: 20000,
  });
  return Buffer.from(res.data);
}

async function prefetchImages(products) {
  const cache = new Map();

  for (const p of products) {
    if (!p.photo) continue;

    try {
      const buffer = await fetchImageBuffer(p.photo);
      cache.set(p.photo, buffer);
    } catch (err) {
      console.warn("⚠️ Image error:", p.photo, err.message);
    }
  }

  return cache;
}

function buildImageModule(imageCache) {
  return new ImageModule({
    centered: false,

    getImage(tagValue) {
      return imageCache.get(tagValue) || Buffer.alloc(0);
    },

    getSize(img) {
      if (!img || !img.length) return [1, 1];

      try {
        const dim = imageSize(img);
        const max = 140;

        let w = dim.width || max;
        let h = dim.height || max;

        const scale = max / Math.max(w, h);

        if (scale < 1) {
          w = Math.round(w * scale);
          h = Math.round(h * scale);
        }

        return [w, h];
      } catch {
        return [80, 80];
      }
    },
  });
}

function formatDate(value) {
  if (!value) return new Date().toLocaleDateString("uk-UA");

  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;

  return d.toLocaleDateString("uk-UA");
}

function formatPrice(value) {
  const number = Number(String(value || "0").replace(/[^\d.,]/g, "").replace(",", "."));

  if (Number.isNaN(number)) {
    return value ? String(value) : "";
  }

  return Math.round(number).toLocaleString("uk-UA").replace(/\u00A0/g, " ") + " UAH";
}

// ---------------------------------------------------------------------
// GENERATE (тільки для авторизованих)
// ---------------------------------------------------------------------
app.post("/generate", requireAuth, async (req, res) => {
  try {
    console.log("🔥 /generate CALLED by", req.user.email);

    const {
      clientName,
      clientDate,
      managerPhone,
      managerEmail,
      managerName,
      deliveryText,
      installmentText,
      longInstallmentText,
      grandTotalEnabled,
    } = req.body;

    const rawProducts = req.body.products || req.body.items || [];

    if (!fs.existsSync(TEMPLATE_PATH)) {
      return res.status(500).json({
        error: `Template not found: ${TEMPLATE_PATH}`,
      });
    }

    const products = rawProducts.map((p, i) => {
      const title = clean(
        p.title || p.name || p.Name || p["Найменування товару, модель, виробник"]
      );

      const description = clean(p.description || p.Description);
      const countryName = clean(p.country || p.Country);
      const photo = clean(p.photo || p.Photo);

      const quantity = Number(p.quantity || p.Quantity || p["Кіль-кість"] || 1);
      const priceNumber = parsePrice(p.price || p.Price || p.priceOriginal);
      const discount = normalizeDiscount(p.discount);
      const priceWithDiscountNumber = getDiscountedPrice(priceNumber, discount);

      return {
        index: String(i + 1),
        title,
        description,
        country: countryName ? `Країна виробник: ${countryName}` : "",
        photo,

        quantity,

        price: formatPrice(priceNumber),
        priceOriginal: formatPrice(priceNumber),

        discount,
        showDiscount: discount > 0,
        discountLabel: discount > 0 ? discount + "%" : "",

        priceWithDiscount: discount > 0 ? formatPrice(priceWithDiscountNumber) : "",
        finalPrice: formatPrice(priceWithDiscountNumber),

        total: formatPrice(priceWithDiscountNumber * quantity),
        totalOriginal: formatPrice(priceNumber * quantity),

        discountRows:
          discount > 0
            ? [
                {
                  discountText: "Знижка",
                  discountLabel: discount + "%",
                  priceWithDiscount: formatPrice(priceWithDiscountNumber),
                  totalWithDiscount: formatPrice(priceWithDiscountNumber * quantity),
                },
              ]
            : [],
      };
    });

    const imageCache = await prefetchImages(products);
    const imageModule = buildImageModule(imageCache);

    const zip = loadTemplateZip();

    const doc = new Docxtemplater(zip, {
      modules: [imageModule],
      paragraphLoop: true,
      linebreaks: true,
      nullGetter() {
        return "";
      },
    });

    let grandTotal = "";

    if (grandTotalEnabled) {
      const grandTotalNumber = products.reduce((sum, p) => {
        const numeric = Number(String(p.total).replace(/[^\d.,]/g, "").replace(",", "."));
        return sum + (isNaN(numeric) ? 0 : numeric);
      }, 0);

      grandTotal = `Загальна вартість комерційної пропозиції: ${formatPrice(grandTotalNumber)}`;
    }

    doc.render({
      clientName: clientName || "Клієнт",
      clientDate: formatDate(clientDate),
      managerPhone: managerPhone || "",
      managerEmail: managerEmail || "",
      managerName: managerName || "",
      deliveryText: deliveryText || "",
      installmentText: installmentText || "",
      longInstallmentText: longInstallmentText || "",
      products,
      grandTotal,
    });

    const buffer = doc.getZip().generate({
      type: "nodebuffer",
      compression: "DEFLATE",
    });

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    );
    res.setHeader("Content-Disposition", 'attachment; filename="KP.docx"');

    res.send(buffer);
  } catch (err) {
    console.error("❌ FULL ERROR:", err);

    const details =
      err.properties?.errors?.map((e) => e.message).join("; ") || err.message;

    res.status(500).json({ error: details });
  }
});

const PORT = process.env.PORT || 3001;

const server = app.listen(PORT, () => {
  console.log(`🚀 UHODA server running on http://localhost:${PORT}`);
});

server.on("error", (err) => {
  console.error("❌ SERVER ERROR:", err);
});
