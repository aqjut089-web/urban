const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env") });

const express = require("express");
const nodemailer = require("nodemailer");
const Stripe = require("stripe");

const PORT = Number(process.env.PORT) || 3000;
const STRIPE_SECRET_KEY = (process.env.STRIPE_SECRET_KEY || "").trim();
const WEBHOOK_SECRET = (process.env.STRIPE_WEBHOOK_SECRET || "").trim();
const MAIL_USER = (process.env.NODEMAILER_USER || "").trim();
const MAIL_PASS = (process.env.NODEMAILER_PASSWORD || "").replace(/\s+/g, "");

const stripe = STRIPE_SECRET_KEY.startsWith("sk_") ? new Stripe(STRIPE_SECRET_KEY) : null;
const app = express();
const shopFile = path.join(__dirname, "..", "urban_tuxedo.html");

app.set("trust proxy", 1);

const mailer = nodemailer.createTransport({
  service: process.env.NODEMAILER_SERVICE || "gmail",
  auth: {
    user: MAIL_USER,
    pass: MAIL_PASS,
  },
});

function requireStripe() {
  if (!stripe) {
    const error = new Error("STRIPE_SECRET_KEY is not configured.");
    error.status = 500;
    throw error;
  }
  return stripe;
}

function money(amount) {
  const n = Number(amount);
  const safe = Number.isFinite(n) ? n : 0;
  return "£" + safe.toFixed(2);
}

function orderStamp() {
  return new Date().toLocaleString("en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Europe/London",
  });
}

function splitCityPostcode(value) {
  const text = String(value || "").trim();
  const match = text.match(/([A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2})/i);
  if (!match) return { city: text, postal_code: undefined };
  const city = text.replace(match[1], "").replace(/[,\s]+$/g, "").replace(/^[,\s]+/g, "").trim();
  return {
    city: city || text,
    postal_code: match[1].toUpperCase(),
  };
}

function parseCustomer(body) {
  const source = body || {};
  const name = String(source.name || "").trim().slice(0, 120);
  const email = String(source.email || "").trim().slice(0, 160);
  const phone = String(source.phone || "").trim().slice(0, 40);
  const address = String(source.address || "").trim().slice(0, 200);
  const cityLine = String(source.city || "").trim().slice(0, 80);
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !phone || !address || !cityLine) {
    const error = new Error("Enter your name, email, phone, and UK delivery address.");
    error.status = 400;
    throw error;
  }
  return { name, email, phone, address, cityLine, ...splitCityPostcode(cityLine) };
}

function parseItems(items) {
  if (!Array.isArray(items) || items.length === 0 || items.length > 30) {
    const error = new Error("Add at least one item before paying.");
    error.status = 400;
    throw error;
  }
  return items.map((item) => {
    const name = String(item.name || "").trim().slice(0, 120);
    const color = String(item.color || "").trim().slice(0, 40);
    const size = String(item.size || "").trim().slice(0, 16);
    const qty = Math.round(Number(item.qty));
    const price = Math.round(Number(item.price) * 100) / 100;
    if (!name || !Number.isInteger(qty) || qty < 1 || qty > 10 || !Number.isFinite(price) || price <= 0 || price > 100000) {
      const error = new Error("Check the items in your bag and try again.");
      error.status = 400;
      throw error;
    }
    return { name, color, size, qty, price };
  });
}

function discountRateFor(code) {
  const promo = String(code || "").trim().toUpperCase();
  if (promo === "URBAN20" || promo === "TUXEDO20") return { promo, rate: 0.2 };
  return { promo: "", rate: 0 };
}

function buildOrder({ orderId, customer, items, promo, paid }) {
  const subtotal = items.reduce((sum, item) => sum + item.price * item.qty, 0);
  const discount = Math.round(subtotal * (promo.rate || 0) * 100) / 100;
  const total = Math.round((subtotal - discount) * 100) / 100;
  return {
    orderId,
    createdAt: orderStamp(),
    customerName: customer.name,
    email: customer.email,
    phone: customer.phone,
    address: `${customer.address}, ${customer.cityLine}`,
    paymentMethod: paid ? "Stripe" : "Order",
    paymentDetails: { methodLabel: paid ? "Stripe" : "Payment chosen at checkout" },
    items,
    promoCode: promo.promo,
    subtotal: Math.round(subtotal * 100) / 100,
    discount,
    total,
    status: paid ? "Confirmed" : "Awaiting confirmation",
  };
}

function emailText(order, paid) {
  const lines = order.items.map((item) => {
    const detail = [item.color, item.size ? "Size " + item.size : ""].filter(Boolean).join(", ");
    return `- ${item.qty} × ${item.name}${detail ? " (" + detail + ")" : ""} — ${money(item.price * item.qty)}`;
  });
  return [
    paid
      ? `Thank you, ${order.customerName}. Your Urban Tuxedo payment has been received.`
      : `Thank you, ${order.customerName}. We have received your Urban Tuxedo order.`,
    "",
    `Order: #${order.orderId}`,
    `Payment: ${order.paymentDetails.methodLabel}`,
    `Status: ${order.status}`,
    "",
    "Items:",
    ...lines,
    "",
    `Subtotal: ${money(order.subtotal)}`,
    `Discount: -${money(order.discount)}`,
    `Total: ${money(order.total)}`,
    "",
    "Delivery:",
    order.address,
    order.phone,
    "",
    paid
      ? "We will email you again when the order is on its way."
      : "We will email you when this order is confirmed.",
    "",
    "Urban Tuxedo",
  ].join("\n");
}

async function sendOrderEmail(order, paid) {
  if (!MAIL_USER || !MAIL_PASS) {
    throw new Error("Email is not configured.");
  }
  await mailer.sendMail({
    from: `Urban Tuxedo <${MAIL_USER}>`,
    to: order.email,
    bcc: MAIL_USER,
    replyTo: MAIL_USER,
    subject: paid
      ? `Payment received for Urban Tuxedo order #${order.orderId}`
      : `We have received Urban Tuxedo order #${order.orderId}`,
    text: emailText(order, paid),
  });
}

async function getPaymentIntent(stripeClient, session) {
  if (!session.payment_intent) return null;
  if (typeof session.payment_intent === "object") return session.payment_intent;
  return stripeClient.paymentIntents.retrieve(session.payment_intent);
}

async function buildOrderFromStripeSession(stripeClient, session) {
  const meta = session.metadata || {};
  if (!meta.orderId) return null;

  const lineItemsPage = await stripeClient.checkout.sessions.listLineItems(session.id, {
    limit: 100,
    expand: ["data.price.product"],
  });

  const items = lineItemsPage.data.map((li) => {
    const product = li.price && typeof li.price.product === "object" ? li.price.product : null;
    const productMeta = (product && product.metadata) || {};
    const qty = Number(li.quantity) || 1;
    const unitAmount =
      li.price && li.price.unit_amount != null
        ? Number(li.price.unit_amount)
        : Math.round(Number(li.amount_subtotal || 0) / qty);
    return {
      name: (product && product.name) || li.description || "Item",
      color: productMeta.color || "",
      size: productMeta.size || "",
      qty,
      price: Math.round(unitAmount) / 100,
    };
  });

  const computedSubtotal = Math.round(items.reduce((sum, item) => sum + item.price * item.qty, 0) * 100) / 100;
  const subtotal = meta.subtotal !== undefined && meta.subtotal !== "" ? Number(meta.subtotal) : computedSubtotal;
  const discount = meta.discount !== undefined && meta.discount !== "" ? Number(meta.discount) : 0;

  return {
    orderId: meta.orderId,
    createdAt: meta.createdAt || orderStamp(),
    customerName: meta.customerName || (session.customer_details && session.customer_details.name) || "",
    email: meta.email || (session.customer_details && session.customer_details.email) || "",
    phone: meta.phone || (session.customer_details && session.customer_details.phone) || "",
    address: meta.address || "",
    paymentMethod: "Stripe",
    paymentDetails: { methodLabel: "Stripe" },
    items,
    promoCode: meta.promoCode || "",
    subtotal: Number.isFinite(subtotal) ? subtotal : computedSubtotal,
    discount: Number.isFinite(discount) ? discount : 0,
    total: Math.round(Number(session.amount_total || 0)) / 100,
    status: "Confirmed",
  };
}

async function sendPaidEmailOnce(stripeClient, session, order) {
  const pi = await getPaymentIntent(stripeClient, session);
  const emailState = (pi && pi.metadata && pi.metadata.confirmationEmail) || "";
  if (emailState === "sent") return { emailed: true };
  if (emailState.startsWith("sending:")) {
    const startedAt = Number(emailState.slice("sending:".length));
    if (Number.isFinite(startedAt) && Date.now() - startedAt < 120000) {
      return { emailed: false, emailError: "The confirmation email is already being sent." };
    }
  }

  if (pi) {
    await stripeClient.paymentIntents.update(pi.id, {
      metadata: { confirmationEmail: `sending:${Date.now()}` },
    });
  }

  try {
    await sendOrderEmail(order, true);
    if (pi) {
      await stripeClient.paymentIntents.update(pi.id, {
        metadata: { confirmationEmail: "sent" },
      });
    }
    return { emailed: true };
  } catch (err) {
    if (pi) {
      await stripeClient.paymentIntents
        .update(pi.id, { metadata: { confirmationEmail: "" } })
        .catch(() => {});
    }
    console.error("Confirmation email failed:", err.message);
    return {
      emailed: false,
      emailError: "Payment received, but the confirmation email could not be sent. Refresh this page to try the email again.",
    };
  }
}

function publicBase(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, "");
  return `${req.protocol}://${req.get("host")}`;
}

app.post("/api/stripe/webhook", express.raw({ type: "application/json" }), async (req, res) => {
  if (!WEBHOOK_SECRET) return res.status(400).send("Webhook secret is not set.");
  let stripeClient;
  let event;
  try {
    stripeClient = requireStripe();
    event = stripeClient.webhooks.constructEvent(req.body, req.headers["stripe-signature"], WEBHOOK_SECRET);
  } catch (err) {
    return res.status(err.status || 400).send(`Webhook Error: ${err.message}`);
  }

  if (event.type === "checkout.session.completed") {
    const session = event.data.object;
    if (session.payment_status === "paid") {
      const order = await buildOrderFromStripeSession(stripeClient, session);
      if (order) {
        await sendPaidEmailOnce(stripeClient, session, order);
      }
    }
  }

  res.json({ received: true });
});

app.use(express.json({ limit: "80kb" }));

app.get("/api/health", (req, res) => {
  res.json({ ok: true, currency: "gbp" });
});

app.post("/api/checkout", async (req, res) => {
  try {
    const stripeClient = requireStripe();
    const customer = parseCustomer(req.body.customer);
    const items = parseItems(req.body.items);
    const promo = discountRateFor(req.body.promoCode);
    const orderId = "UT-" + Math.floor(10000 + Math.random() * 89999);
    const order = buildOrder({ orderId, customer, items, promo, paid: false });

    if (Math.round(order.total * 100) < 30) {
      return res.status(400).json({ error: "The order total is below the minimum card payment of £0.30." });
    }

    const stripeCustomer = await stripeClient.customers.create({
      email: customer.email,
      name: customer.name,
      phone: customer.phone,
      address: {
        line1: customer.address,
        city: customer.city,
        postal_code: customer.postal_code,
        country: "GB",
      },
      shipping: {
        name: customer.name,
        phone: customer.phone,
        address: {
          line1: customer.address,
          city: customer.city,
          postal_code: customer.postal_code,
          country: "GB",
        },
      },
    });

    let discounts;
    if (promo.rate > 0) {
      const coupon = await stripeClient.coupons.create({
        percent_off: promo.rate * 100,
        duration: "once",
        max_redemptions: 1,
        name: promo.promo,
      });
      discounts = [{ coupon: coupon.id }];
    }

    const base = publicBase(req);
    const session = await stripeClient.checkout.sessions.create({
      mode: "payment",
      customer: stripeCustomer.id,
      payment_method_types: ["card"],
      line_items: items.map((item) => ({
        quantity: item.qty,
        price_data: {
          currency: "gbp",
          unit_amount: Math.round(item.price * 100),
          product_data: {
            name: item.name,
            description: [item.color, item.size ? "Size " + item.size : ""].filter(Boolean).join(" · ") || undefined,
            metadata: {
              color: item.color || "",
              size: item.size || "",
            },
          },
        },
      })),
      discounts,
      locale: "en-GB",
      billing_address_collection: "auto",
      shipping_address_collection: { allowed_countries: ["GB"] },
      payment_intent_data: {
        description: `Urban Tuxedo ${orderId}`,
        metadata: { orderId },
      },
      metadata: {
        orderId,
        createdAt: order.createdAt,
        customerName: order.customerName,
        email: order.email,
        phone: order.phone,
        address: order.address,
        promoCode: order.promoCode || "",
        subtotal: String(order.subtotal),
        discount: String(order.discount),
      },
      success_url: `${base}/?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${base}/?checkout=cancel`,
    });

    res.json({ url: session.url, orderId });
  } catch (err) {
    const status = err.status || 500;
    console.error("Checkout failed:", err.message);
    res.status(status).json({
      error: status === 400 ? err.message : "Stripe could not start the payment. Try again.",
    });
  }
});

app.post("/api/checkout/confirm", async (req, res) => {
  try {
    const stripeClient = requireStripe();
    const sessionId = String(req.body.sessionId || "");
    if (!sessionId.startsWith("cs_")) {
      return res.status(400).json({ error: "Missing Stripe session." });
    }
    const session = await stripeClient.checkout.sessions.retrieve(sessionId, {
      expand: ["payment_intent"],
    });
    if (session.payment_status !== "paid") {
      return res.status(402).json({ error: "This payment is not complete." });
    }
    const order = await buildOrderFromStripeSession(stripeClient, session);
    if (!order) {
      return res.status(404).json({ error: "We could not find this checkout. Use the receipt email from Stripe if you were charged." });
    }
    const emailResult = await sendPaidEmailOnce(stripeClient, session, order);
    res.json({ order, ...emailResult });
  } catch (err) {
    console.error("Confirm failed:", err.message);
    res.status(err.status || 500).json({ error: "Could not confirm the Stripe payment." });
  }
});

app.post("/api/orders/notify", async (req, res) => {
  try {
    const source = req.body.order || {};
    const customer = parseCustomer({
      name: source.customerName,
      email: source.email,
      phone: source.phone,
      address: source.address,
      city: "UK",
    });
    const items = parseItems(source.items);
    const subtotal = Math.round(items.reduce((sum, item) => sum + item.price * item.qty, 0) * 100) / 100;
    let discount = Math.round(Number(source.discount) * 100) / 100;
    if (!Number.isFinite(discount) || discount < 0 || discount > subtotal) discount = 0;
    const order = {
      orderId: String(source.orderId || "").slice(0, 40),
      createdAt: orderStamp(),
      customerName: customer.name,
      email: customer.email,
      phone: customer.phone,
      address: String(source.address || "").slice(0, 240),
      paymentMethod: String(source.paymentMethod || "Order").slice(0, 40),
      paymentDetails: {
        methodLabel: String(source.paymentLabel || "Payment chosen at checkout").slice(0, 80),
      },
      items,
      promoCode: String(source.promoCode || "").slice(0, 20),
      subtotal,
      discount,
      total: Math.round((subtotal - discount) * 100) / 100,
      status: "Awaiting confirmation",
    };
    if (!/^UT-\d{5}$/.test(order.orderId) || !Number.isFinite(order.total)) {
      return res.status(400).json({ error: "This order could not be emailed." });
    }
    await sendOrderEmail(order, false);
    res.json({ emailed: true });
  } catch (err) {
    console.error("Order email failed:", err.message);
    res.status(err.status || 500).json({ error: "The confirmation email could not be sent." });
  }
});

app.get("/", (req, res) => {
  res.sendFile(shopFile);
});

if (require.main === module) {
  if (!stripe) {
    console.error("STRIPE_SECRET_KEY is missing from server/.env");
    process.exit(1);
  }
  app.listen(PORT, "127.0.0.1", () => {
    console.log(`Urban Tuxedo is running at http://127.0.0.1:${PORT}`);
    mailer.verify().then(
      () => console.log("Order emails are ready."),
      (err) => console.error("Order email login failed:", err.message)
    );
  });
}

module.exports = app;
