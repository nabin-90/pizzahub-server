import express from "express";
import cors from "cors";
import "dotenv/config";

import { connectDB } from "./config/db.js";

import { verifyToken } from "./middleware/verifyToken.js";
import { verifyRole } from "./middleware/verifyRole.js";

import Stripe from "stripe";

import { ObjectId } from "mongodb";

const app = express();

const stripeSecretKey = process.env.STRIPE_SECRET_KEY;

if (!stripeSecretKey) {
  throw new Error("STRIPE_SECRET_KEY is missing from environment variables.");
}

const stripe = new Stripe(stripeSecretKey);

app.use(
  cors({
    origin: process.env.CLIENT_URL,
  }),
);

const getStripeId = (value) =>
  typeof value === "string" ? value : value?.id || null;

const getVendorFilter = (userId) => {
  const conditions = [{ id: userId }, { _id: userId }];

  if (ObjectId.isValid(userId)) {
    conditions.push({
      _id: new ObjectId(userId),
    });
  }

  return {
    $or: conditions,
    role: "vendor",
  };
};

const getSubscriptionExpiry = (subscription) => {
  const itemPeriodEnds = (subscription.items?.data || []).map(
    (item) => item.current_period_end || 0,
  );

  const periodEnd =
    subscription.current_period_end || Math.max(0, ...itemPeriodEnds);

  return periodEnd ? new Date(periodEnd * 1000) : null;
};

const hasActivePremiumSubscription = (vendor) => {
  const expiryTime = vendor?.subscriptionExpiresAt
    ? new Date(vendor.subscriptionExpiresAt).getTime()
    : 0;

  return (
    vendor?.subscriptionPlan === "premium" &&
    Number.isFinite(expiryTime) &&
    expiryTime > Date.now()
  );
};

const hasExpectedPrice = (subscription) =>
  (subscription.items?.data || []).some(
    (item) => item.price?.id === process.env.STRIPE_PRICE_ID,
  );

// Stripe webhook — MUST be before express.json()

app.post(
  "/stripe/webhook",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    const signature = req.headers["stripe-signature"];
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

    if (!webhookSecret || !process.env.STRIPE_PRICE_ID) {
      return res.status(500).send({
        success: false,
        message: "Stripe webhook configuration is incomplete.",
      });
    }

    // 1. Verify Stripe webhook signature
    let event;

    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        signature,
        webhookSecret,
      );
    } catch (error) {
      console.error("Stripe webhook signature verification failed.");

      return res.status(400).send({
        success: false,
        message: "Invalid Stripe webhook signature.",
      });
    }

    try {
      const db = await connectDB();

      const usersCollection = db.collection("users");
      const transactionsCollection = db.collection("transactions");

      switch (event.type) {
        // ==========================================
        // 1. Checkout completed
        // Save subscription and Checkout references.
        // Do NOT activate Premium here.
        // ==========================================
        case "checkout.session.completed": {
          const checkout = event.data.object;

          const userId = checkout.metadata?.userId;

          if (
            checkout.mode !== "subscription" ||
            checkout.status !== "complete" ||
            !userId ||
            checkout.client_reference_id !== userId ||
            checkout.metadata?.role !== "vendor" ||
            checkout.metadata?.plan !== "premium"
          ) {
            break;
          }

          const subscriptionId = getStripeId(checkout.subscription);

          if (!subscriptionId) break;

          const subscription =
            await stripe.subscriptions.retrieve(subscriptionId);

          if (
            !hasExpectedPrice(subscription) ||
            subscription.metadata?.userId !== userId ||
            subscription.metadata?.role !== "vendor" ||
            subscription.metadata?.plan !== "premium"
          ) {
            break;
          }

          const vendorFilter = getVendorFilter(userId);

          const vendor = await usersCollection.findOne(vendorFilter);

          if (!vendor) break;

          const invoiceId =
            getStripeId(checkout.invoice) ||
            getStripeId(subscription.latest_invoice);

          // Save Stripe references to the Vendor.
          await usersCollection.updateOne(vendorFilter, {
            $set: {
              stripeCustomerId: getStripeId(checkout.customer),

              stripeSubscriptionId: subscription.id,
              stripeSubscriptionStatus: subscription.status,

              stripeCheckoutSessionId: checkout.id,
              stripeCheckoutInvoiceId: invoiceId,
            },
          });

          // If invoice.paid was processed first,
          // attach the Checkout Session ID to its transaction.
          if (invoiceId) {
            await transactionsCollection.updateOne(
              {
                stripeInvoiceId: invoiceId,
              },
              {
                $set: {
                  stripeSessionId: checkout.id,
                },
              },
            );
          }

          break;
        }

        // ==========================================
        // 2. Payment successful
        // Activate Premium and save transaction.
        // ==========================================
        case "invoice.paid": {
          const invoice = event.data.object;

          const subscriptionId =
            getStripeId(invoice.subscription) ||
            getStripeId(invoice.parent?.subscription_details?.subscription);

          if (!subscriptionId) break;

          const subscription =
            await stripe.subscriptions.retrieve(subscriptionId);

          const userId = subscription.metadata?.userId;

          if (
            !userId ||
            subscription.metadata?.role !== "vendor" ||
            subscription.metadata?.plan !== "premium" ||
            !hasExpectedPrice(subscription)
          ) {
            break;
          }

          if (!["active", "trialing"].includes(subscription.status)) {
            break;
          }

          const vendorFilter = getVendorFilter(userId);

          const vendor = await usersCollection.findOne(vendorFilter);

          if (!vendor) break;

          // Avoid an old active subscription replacing
          // another currently active subscription.
          const existingExpiry = vendor.subscriptionExpiresAt
            ? new Date(vendor.subscriptionExpiresAt).getTime()
            : 0;

          const existingPremiumIsActive =
            vendor.subscriptionPlan === "premium" &&
            Number.isFinite(existingExpiry) &&
            existingExpiry > Date.now();

          if (
            existingPremiumIsActive &&
            vendor.stripeSubscriptionId &&
            vendor.stripeSubscriptionId !== subscription.id
          ) {
            break;
          }

          const subscriptionExpiresAt = getSubscriptionExpiry(subscription);

          if (!subscriptionExpiresAt) {
            console.error("Stripe subscription expiry date is missing.");

            break;
          }

          const invoiceId = invoice.id;

          const checkoutSessionId =
            vendor.stripeCheckoutInvoiceId === invoiceId
              ? vendor.stripeCheckoutSessionId || null
              : null;

          // Activate Premium only after verified invoice.paid.
          await usersCollection.updateOne(vendorFilter, {
            $set: {
              subscriptionPlan: "premium",
              subscriptionExpiresAt,

              stripeCustomerId: getStripeId(invoice.customer),

              stripeSubscriptionId: subscription.id,
              stripeSubscriptionStatus: subscription.status,

              subscriptionCancelAtPeriodEnd:
                subscription.cancel_at_period_end || false,

              updatedAt: new Date(),
            },
          });

          // Stripe USD amounts are stored in cents.
          // Convert to major currency units for the assignment.
          const amount = Number(((invoice.amount_paid || 0) / 100).toFixed(2));

          const paidAt = invoice.status_transitions?.paid_at;

          // One transaction per invoice.
          // Repeated webhook events update the same transaction.
          await transactionsCollection.updateOne(
            {
              stripeInvoiceId: invoiceId,
            },
            {
              $set: {
                vendorId: userId,
                plan: "premium",

                amount,
                currency: invoice.currency || "usd",

                ...(checkoutSessionId
                  ? { stripeSessionId: checkoutSessionId }
                  : {}),

                stripeSubscriptionId: subscription.id,
                status: "paid",
              },

              $setOnInsert: {
                stripeInvoiceId: invoiceId,

                createdAt: paidAt
                  ? new Date(paidAt * 1000)
                  : new Date(event.created * 1000),
              },
            },
            {
              upsert: true,
            },
          );

          break;
        }

        // ==========================================
        // 3. Subscription created or updated
        // Update status, cancellation and expiry.
        // ==========================================
        case "customer.subscription.created":
        case "customer.subscription.updated": {
          const subscription = event.data.object;

          const userId = subscription.metadata?.userId;

          if (
            !userId ||
            subscription.metadata?.role !== "vendor" ||
            subscription.metadata?.plan !== "premium" ||
            !hasExpectedPrice(subscription)
          ) {
            break;
          }

          const vendorFilter = getVendorFilter(userId);

          const vendor = await usersCollection.findOne(vendorFilter);

          if (!vendor) break;

          // Do not let an old subscription update a newer one.
          if (
            vendor.stripeSubscriptionId &&
            vendor.stripeSubscriptionId !== subscription.id
          ) {
            break;
          }

          const subscriptionExpiresAt = getSubscriptionExpiry(subscription);

          const terminalStatuses = ["canceled", "unpaid", "incomplete_expired"];

          const isTerminal = terminalStatuses.includes(subscription.status);

          const updateOperation = {
            $set: {
              stripeSubscriptionId: subscription.id,
              stripeSubscriptionStatus: subscription.status,

              subscriptionCancelAtPeriodEnd:
                subscription.cancel_at_period_end || false,

              updatedAt: new Date(),

              ...(isTerminal
                ? {
                    subscriptionPlan: "free",
                    subscriptionCancelAtPeriodEnd: false,
                  }
                : {}),
            },
          };

          if (isTerminal) {
            updateOperation.$unset = {
              subscriptionExpiresAt: "",
            };
          } else if (subscriptionExpiresAt) {
            updateOperation.$set.subscriptionExpiresAt = subscriptionExpiresAt;
          }

          await usersCollection.updateOne(
            {
              ...vendorFilter,
              ...(vendor.stripeSubscriptionId
                ? { stripeSubscriptionId: subscription.id }
                : {}),
            },
            updateOperation,
          );

          break;
        }

        // ==========================================
        // 4. Subscription cancelled or expired
        // Downgrade Vendor to Free.
        // ==========================================
        case "customer.subscription.deleted": {
          const subscription = event.data.object;

          const userId = subscription.metadata?.userId;

          if (
            !userId ||
            subscription.metadata?.role !== "vendor" ||
            subscription.metadata?.plan !== "premium"
          ) {
            break;
          }

          await usersCollection.updateOne(
            {
              ...getVendorFilter(userId),
              stripeSubscriptionId: subscription.id,
            },
            {
              $set: {
                subscriptionPlan: "free",
                stripeSubscriptionStatus: "canceled",

                subscriptionCancelAtPeriodEnd: false,

                updatedAt: new Date(),
              },

              $unset: {
                subscriptionExpiresAt: "",
              },
            },
          );

          break;
        }

        // ==========================================
        // 5. Payment failed
        // Save failed transaction.
        // Do NOT activate Premium.
        // ==========================================
        case "invoice.payment_failed": {
          const invoice = event.data.object;

          const subscriptionId =
            getStripeId(invoice.subscription) ||
            getStripeId(invoice.parent?.subscription_details?.subscription);

          if (!subscriptionId) break;

          const subscription =
            await stripe.subscriptions.retrieve(subscriptionId);

          const userId = subscription.metadata?.userId;

          if (
            !userId ||
            subscription.metadata?.role !== "vendor" ||
            subscription.metadata?.plan !== "premium" ||
            !hasExpectedPrice(subscription)
          ) {
            break;
          }

          const vendorFilter = getVendorFilter(userId);

          const vendor = await usersCollection.findOne(vendorFilter);

          if (!vendor) break;

          // A late failed event must not overwrite
          // an invoice that has already been paid.
          const existingTransaction = await transactionsCollection.findOne({
            stripeInvoiceId: invoice.id,
          });

          if (existingTransaction?.status === "paid") {
            break;
          }

          const checkoutSessionId =
            vendor.stripeCheckoutInvoiceId === invoice.id
              ? vendor.stripeCheckoutSessionId || null
              : null;

          // Do not allow an old subscription to overwrite
          // the vendor's current subscription reference.
          if (
            !vendor.stripeSubscriptionId ||
            vendor.stripeSubscriptionId === subscription.id
          ) {
            await usersCollection.updateOne(vendorFilter, {
              $set: {
                ...(vendor.stripeSubscriptionId
                  ? {}
                  : { stripeSubscriptionId: subscription.id }),
                stripeSubscriptionStatus: subscription.status,
                updatedAt: new Date(),
              },
            });
          }

          const amountDue = Number(
            ((invoice.amount_due || 0) / 100).toFixed(2),
          );

          await transactionsCollection.updateOne(
            {
              stripeInvoiceId: invoice.id,
            },
            {
              $set: {
                vendorId: userId,
                plan: "premium",

                amount: amountDue,
                currency: invoice.currency || "usd",

                ...(checkoutSessionId
                  ? { stripeSessionId: checkoutSessionId }
                  : {}),

                stripeSubscriptionId: subscription.id,
                status: "failed",
              },

              $setOnInsert: {
                stripeInvoiceId: invoice.id,
                createdAt: new Date(event.created * 1000),
              },
            },
            {
              upsert: true,
            },
          );

          break;
        }

        default:
          // Ignore unsupported Stripe events.
          break;
      }

      return res.status(200).send({
        received: true,
      });
    } catch (error) {
      console.error("Stripe webhook processing error:", error.message);

      return res.status(500).send({
        success: false,
        message: "Webhook processing failed.",
      });
    }
  },
);

// JSON middleware for all remaining API routes
app.use(express.json());

const port = process.env.PORT || 8000;

app.get("/", (req, res) => {
  res.send("PizzaHub Server is Running!");
});

app.get("/health", (req, res) => {
  res.send({
    success: true,
    message: "PizzaHub API is healthy",
  });
});

// Get featured approved and active menu items
app.get("/menu/featured", async (req, res) => {
  try {
    const db = await connectDB();

    // Approved items only.
    // Inactive items have status "inactive", so they are excluded.
    const items = await db
      .collection("menuItems")
      .find({ status: "approved" })
      .sort({ createdAt: -1 })
      .limit(30)
      .toArray();

    if (items.length === 0) {
      return res.status(200).send({
        success: true,
        items: [],
      });
    }

    // Collect unique vendor IDs
    const vendorIds = [
      ...new Set(
        items.map((item) => item.vendorId?.toString()).filter(Boolean),
      ),
    ];

    // Find related vendors
    const vendorConditions = vendorIds.flatMap((id) => {
      const conditions = [{ id }, { _id: id }];

      if (ObjectId.isValid(id)) {
        conditions.push({
          _id: new ObjectId(id),
        });
      }

      return conditions;
    });

    const vendors = vendorConditions.length
      ? await db
          .collection("users")
          .find(
            { $or: vendorConditions },
            {
              projection: {
                name: 1,
                image: 1,
                businessName: 1,
                subscriptionPlan: 1,
                subscriptionExpiresAt: 1,
                role: 1,
              },
            },
          )
          .toArray()
      : [];

    // Attach vendor details to each menu item
    const featuredItems = items.map((item) => {
      const vendorId = item.vendorId?.toString();

      const vendor = vendors.find(
        (user) =>
          String(user.id || "") === vendorId ||
          String(user._id || "") === vendorId,
      );

      return {
        ...item,
        _id: item._id?.toString() || item.id,
        vendorId,
        images: Array.isArray(item.images)
          ? item.images
          : item.image
            ? [item.image]
            : [],
        vendor: vendor
          ? {
              name: vendor.name,
              businessName: vendor.businessName || vendor.name,
              image: vendor.image || "",
              subscriptionPlan: hasActivePremiumSubscription(vendor)
                ? "premium"
                : "free",
            }
          : null,
      };
    });

    // Give Premium vendors featured placement
    featuredItems.sort((a, b) => {
      const aPremium = a.vendor?.subscriptionPlan === "premium" ? 1 : 0;

      const bPremium = b.vendor?.subscriptionPlan === "premium" ? 1 : 0;

      return bPremium - aPremium;
    });

    res.status(200).send({
      success: true,
      items: featuredItems.slice(0, 6),
    });
  } catch (error) {
    console.error("Featured menu error:", error);

    res.status(500).send({
      success: false,
      message: "Failed to load featured menu items.",
    });
  }
});

app.get("/menu", async (req, res) => {
  try {
    const db = await connectDB();

    const {
      search = "",
      category = "",
      location = "",
      sort = "newest",
      page = "1",
      limit = "12",
    } = req.query;

    // Escape regex special characters
    const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    const pageNumber = Math.max(1, parseInt(page, 10) || 1);
    const limitNumber = Math.min(24, Math.max(1, parseInt(limit, 10) || 12));

    // Public users can only see approved items
    const query = {
      status: "approved",
    };

    if (typeof search === "string" && search.trim()) {
      query.itemName = {
        $regex: escapeRegex(search.trim()),
        $options: "i",
      };
    }

    if (typeof category === "string" && category.trim()) {
      query.category = {
        $regex: `^${escapeRegex(category.trim())}$`,
        $options: "i",
      };
    }

    if (typeof location === "string" && location.trim()) {
      query.location = {
        $regex: escapeRegex(location.trim()),
        $options: "i",
      };
    }

    const sortOptions = {
      newest: { createdAt: -1 },
      price_asc: { price: 1 },
      price_desc: { price: -1 },
    };

    const sortBy = sortOptions[sort] || sortOptions.newest;

    const totalItems = await db.collection("menuItems").countDocuments(query);

    const items = await db
      .collection("menuItems")
      .find(query)
      .sort(sortBy)
      .skip((pageNumber - 1) * limitNumber)
      .limit(limitNumber)
      .toArray();

    // Get related vendor information
    const vendorIds = [
      ...new Set(
        items.map((item) => item.vendorId?.toString()).filter(Boolean),
      ),
    ];

    const vendorConditions = vendorIds.flatMap((id) => {
      const conditions = [{ id }, { _id: id }];

      if (ObjectId.isValid(id)) {
        conditions.push({
          _id: new ObjectId(id),
        });
      }

      return conditions;
    });

    const vendors = vendorConditions.length
      ? await db
          .collection("users")
          .find(
            { $or: vendorConditions },
            {
              projection: {
                name: 1,
                image: 1,
                businessName: 1,
                subscriptionPlan: 1,
                subscriptionExpiresAt: 1,
              },
            },
          )
          .toArray()
      : [];

    const formattedItems = items.map((item) => {
      const vendorId = item.vendorId?.toString();

      const vendor = vendors.find(
        (user) =>
          String(user.id || "") === vendorId ||
          String(user._id || "") === vendorId,
      );

      return {
        ...item,
        _id: item._id?.toString() || item.id,
        vendorId,
        images: Array.isArray(item.images)
          ? item.images
          : item.image
            ? [item.image]
            : [],
        vendor: vendor
          ? {
              name: vendor.name,
              businessName: vendor.businessName || vendor.name,
              image: vendor.image || "",
              subscriptionPlan: hasActivePremiumSubscription(vendor)
                ? "premium"
                : "free",
            }
          : null,
      };
    });

    res.status(200).send({
      success: true,
      items: formattedItems,
      pagination: {
        currentPage: pageNumber,
        totalItems,
        totalPages: Math.ceil(totalItems / limitNumber),
        limit: limitNumber,
      },
    });
  } catch (error) {
    console.error("Browse menu error:", error);

    res.status(500).send({
      success: false,
      message: "Failed to load menu items.",
    });
  }
});

// Get single approved and active menu item
app.get("/menu/:id", verifyToken, async (req, res) => {
  try {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).send({
        success: false,
        message: "Invalid menu item ID.",
      });
    }

    const db = await connectDB();

    const item = await db.collection("menuItems").findOne({
      _id: new ObjectId(id),
      status: "approved",
    });

    if (!item) {
      return res.status(404).send({
        success: false,
        message: "Menu item not found or unavailable.",
      });
    }

    const vendorId = item.vendorId?.toString();

    let vendor = null;

    if (vendorId) {
      const vendorConditions = [{ id: vendorId }, { _id: vendorId }];

      if (ObjectId.isValid(vendorId)) {
        vendorConditions.push({
          _id: new ObjectId(vendorId),
        });
      }

      vendor = await db.collection("users").findOne(
        {
          $or: vendorConditions,
          role: "vendor",
        },
        {
          projection: {
            name: 1,
            email: 1,
            image: 1,
            businessName: 1,
            subscriptionPlan: 1,
            subscriptionExpiresAt: 1,
          },
        },
      );
    }

    const formattedItem = {
      ...item,
      _id: item._id.toString(),
      vendorId,
      images: Array.isArray(item.images)
        ? item.images
        : item.image
          ? [item.image]
          : [],
      vendor: vendor
        ? {
            name: vendor.name,
            businessName: vendor.businessName || vendor.name,
            image: vendor.image || "",
            subscriptionPlan: hasActivePremiumSubscription(vendor)
              ? "premium"
              : "free",
          }
        : null,
    };

    res.status(200).send({
      success: true,
      item: formattedItem,
    });
  } catch (error) {
    console.error("Menu details error:", error);

    res.status(500).send({
      success: false,
      message: "Failed to load menu item details.",
    });
  }
});

// Create a new customer order
app.post(
  "/orders",
  verifyToken,
  verifyRole("customer", "vendor"),
  async (req, res) => {
    try {
      const {
        itemId,
        deliveryDate,
        deliveryAddress,
        message = "",
      } = req.body || {};

      // Validate item ID
      if (!itemId || !ObjectId.isValid(itemId)) {
        return res.status(400).send({
          success: false,
          message: "Invalid menu item ID.",
        });
      }

      // Validate delivery date
      if (
        typeof deliveryDate !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate)
      ) {
        return res.status(400).send({
          success: false,
          message: "Please provide a valid delivery date.",
        });
      }

      const parsedDate = new Date(`${deliveryDate}T00:00:00.000Z`);

      if (
        Number.isNaN(parsedDate.getTime()) ||
        parsedDate.toISOString().slice(0, 10) !== deliveryDate
      ) {
        return res.status(400).send({
          success: false,
          message: "Invalid calendar date.",
        });
      }

      // Validate delivery address
      if (
        typeof deliveryAddress !== "string" ||
        deliveryAddress.trim().length < 8 ||
        deliveryAddress.trim().length > 300
      ) {
        return res.status(400).send({
          success: false,
          message: "Delivery address must be between 8 and 300 characters.",
        });
      }

      // Validate optional message
      if (typeof message !== "string" || message.trim().length > 500) {
        return res.status(400).send({
          success: false,
          message: "Message cannot exceed 500 characters.",
        });
      }

      // Prevent past delivery dates (Bangladesh local date)
      const today = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Dhaka",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date());

      if (deliveryDate < today) {
        return res.status(400).send({
          success: false,
          message: "Delivery date cannot be in the past.",
        });
      }

      const db = await connectDB();

      // Only approved menu items can be ordered
      const item = await db.collection("menuItems").findOne({
        _id: new ObjectId(itemId),
        status: "approved",
      });

      if (!item) {
        return res.status(404).send({
          success: false,
          message: "This menu item is unavailable.",
        });
      }

      const vendorId = item.vendorId?.toString();

      if (!vendorId) {
        return res.status(400).send({
          success: false,
          message: "Menu item has no valid vendor.",
        });
      }

      // Prevent a vendor from ordering their own item
      if (vendorId === req.user.id) {
        return res.status(403).send({
          success: false,
          message: "You cannot order your own menu item.",
        });
      }

      // Prevent duplicate active orders for the same item/date/customer
      const existingOrder = await db.collection("orders").findOne({
        customerId: req.user.id,
        itemId: item._id.toString(),
        deliveryDate,
        status: {
          $in: ["pending", "accepted"],
        },
      });

      if (existingOrder) {
        return res.status(409).send({
          success: false,
          message:
            "You already have an active order for this item and delivery date.",
        });
      }

      const createdAt = new Date();

      // Never trust customerId, vendorId or status from frontend
      const newOrder = {
        itemId: item._id.toString(),
        vendorId,
        customerId: req.user.id,
        deliveryDate,
        deliveryAddress: deliveryAddress.trim(),
        message: message.trim(),
        status: "pending",
        statusHistory: [{ status: "pending", at: createdAt }],
        createdAt,
      };

      const result = await db.collection("orders").insertOne(newOrder);

      res.status(201).send({
        success: true,
        message: "Your order has been placed successfully!",
        orderId: result.insertedId.toString(),
      });
    } catch (error) {
      console.error("Create order error:", error);

      res.status(500).send({
        success: false,
        message: "Failed to place order.",
      });
    }
  },
);

// Customer: Get own orders
app.get(
  "/customer/orders",
  verifyToken,
  verifyRole("customer"),
  async (req, res) => {
    try {
      const db = await connectDB();

      const ordersCollection = db.collection("orders");
      const menuItemsCollection = db.collection("menuItems");
      const usersCollection = db.collection("users");

      // Only the logged-in customer's orders
      const orders = await ordersCollection
        .find({
          customerId: req.user.id,
        })
        .sort({ createdAt: -1 })
        .toArray();

      if (orders.length === 0) {
        return res.status(200).send({
          success: true,
          orders: [],
        });
      }

      // Collect unique menu item IDs
      const itemIds = [
        ...new Set(
          orders
            .map((order) => String(order.itemId))
            .filter((id) => ObjectId.isValid(id)),
        ),
      ];

      // Collect unique vendor IDs
      const vendorIds = [
        ...new Set(
          orders.map((order) => String(order.vendorId)).filter(Boolean),
        ),
      ];

      const items = itemIds.length
        ? await menuItemsCollection
            .find({
              _id: {
                $in: itemIds.map((id) => new ObjectId(id)),
              },
            })
            .toArray()
        : [];

      // Support Better Auth string IDs and ObjectId IDs
      const vendorConditions = vendorIds.flatMap((id) => {
        const conditions = [{ id }, { _id: id }];

        if (ObjectId.isValid(id)) {
          conditions.push({
            _id: new ObjectId(id),
          });
        }

        return conditions;
      });

      const vendors = vendorConditions.length
        ? await usersCollection
            .find(
              {
                $or: vendorConditions,
                role: "vendor",
              },
              {
                projection: {
                  name: 1,
                  email: 1,
                  image: 1,
                  businessName: 1,
                  subscriptionPlan: 1,
                  subscriptionExpiresAt: 1,
                },
              },
            )
            .toArray()
        : [];

      // Attach item and vendor details
      const formattedOrders = orders.map((order) => {
        const item = items.find(
          (menuItem) => menuItem._id.toString() === String(order.itemId),
        );

        const vendor = vendors.find(
          (user) =>
            String(user.id || "") === String(order.vendorId) ||
            String(user._id || "") === String(order.vendorId),
        );

        return {
          ...order,
          _id: order._id.toString(),

          item: item
            ? {
                _id: item._id.toString(),
                itemName: item.itemName,
                images: Array.isArray(item.images)
                  ? item.images
                  : item.image
                    ? [item.image]
                    : [],
                price: item.price,
                category: item.category,
                location: item.location,
              }
            : null,

          vendor: vendor
            ? {
                name: vendor.name || "Vendor",
                businessName:
                  vendor.businessName || vendor.name || "Restaurant",
                email: vendor.email || "",
                image: vendor.image || "",
                subscriptionPlan: hasActivePremiumSubscription(vendor)
                  ? "premium"
                  : "free",
              }
            : null,
        };
      });

      res.status(200).send({
        success: true,
        orders: formattedOrders,
      });
    } catch (error) {
      console.error("Customer orders fetch error:", error);

      res.status(500).send({
        success: false,
        message: "Failed to fetch your orders.",
      });
    }
  },
);

// Customer: Cancel own pending order
app.patch(
  "/customer/orders/:id/cancel",
  verifyToken,
  verifyRole("customer"),
  async (req, res) => {
    try {
      const db = await connectDB();
      const ordersCollection = db.collection("orders");

      const { id } = req.params;

      // Validate order ID
      if (!ObjectId.isValid(id)) {
        return res.status(400).send({
          success: false,
          message: "Invalid order ID.",
        });
      }

      // Find only the logged-in customer's order
      const order = await ordersCollection.findOne({
        _id: new ObjectId(id),
        customerId: req.user.id,
      });

      if (!order) {
        return res.status(404).send({
          success: false,
          message: "Order not found.",
        });
      }

      // Only pending orders can be cancelled
      if (order.status !== "pending") {
        return res.status(409).send({
          success: false,
          message: "Only pending orders can be cancelled.",
        });
      }

      const cancelledAt = new Date();

      // Atomic update: only if it is still pending
      const result = await ordersCollection.updateOne(
        {
          _id: new ObjectId(id),
          customerId: req.user.id,
          status: "pending",
        },
        {
          $set: {
            status: "cancelled",
            cancelledAt,
            updatedAt: cancelledAt,
          },
          $push: {
            statusHistory: { status: "cancelled", at: cancelledAt },
          },
        },
      );

      if (result.modifiedCount === 0) {
        return res.status(409).send({
          success: false,
          message: "This order has already been processed.",
        });
      }

      res.status(200).send({
        success: true,
        message: "Your order has been cancelled successfully.",
        status: "cancelled",
      });
    } catch (error) {
      console.error("Customer order cancellation error:", error);

      res.status(500).send({
        success: false,
        message: "Failed to cancel your order.",
      });
    }
  },
);

// Create menu item - Vendor only
app.post("/menu-items", verifyToken, verifyRole("vendor"), async (req, res) => {
  try {
    const { itemName, category, description, price, location, images } =
      req.body || {};

    const allowedCategories = [
      "Classic Pizzas",
      "Vegetarian Pizzas",
      "Meat Lovers",
      "Specialty / Gourmet Pizzas",
      "Sides & Appetizers",
      "Beverages & Desserts",
    ];

    // Validate item name
    if (
      typeof itemName !== "string" ||
      itemName.trim().length < 2 ||
      itemName.trim().length > 100
    ) {
      return res.status(400).send({
        success: false,
        message: "Item name must be between 2 and 100 characters.",
      });
    }

    // Validate category
    if (!allowedCategories.includes(category)) {
      return res.status(400).send({
        success: false,
        message: "Please select a valid menu category.",
      });
    }

    // Validate description
    if (
      typeof description !== "string" ||
      description.trim().length < 10 ||
      description.trim().length > 2000
    ) {
      return res.status(400).send({
        success: false,
        message: "Description must be between 10 and 2000 characters.",
      });
    }

    // Validate price
    const numericPrice = Number(price);

    if (!Number.isFinite(numericPrice) || numericPrice <= 0) {
      return res.status(400).send({
        success: false,
        message: "Please provide a valid price.",
      });
    }

    // Validate location
    if (
      typeof location !== "string" ||
      location.trim().length < 2 ||
      location.trim().length > 120
    ) {
      return res.status(400).send({
        success: false,
        message: "Please provide a valid location.",
      });
    }

    // Validate ImgBB URLs
    const isValidImgBBUrl = (value) => {
      try {
        const url = new URL(value);

        return (
          url.protocol === "https:" &&
          (url.hostname === "ibb.co" || url.hostname.endsWith(".ibb.co"))
        );
      } catch {
        return false;
      }
    };

    if (
      !Array.isArray(images) ||
      images.length < 1 ||
      images.length > 4 ||
      !images.every(isValidImgBBUrl)
    ) {
      return res.status(400).send({
        success: false,
        message: "Please provide 1 to 4 valid ImgBB image URLs.",
      });
    }

    const db = await connectDB();

    // Check active Premium subscription
    const expiryTime = req.user.subscriptionExpiresAt
      ? new Date(req.user.subscriptionExpiresAt).getTime()
      : 0;

    const isPremium =
      req.user.subscriptionPlan === "premium" &&
      Number.isFinite(expiryTime) &&
      expiryTime > Date.now();

    // Count approved active menu items
    const activeItemCount = await db.collection("menuItems").countDocuments({
      vendorId: req.user.id,
      status: "approved",
    });

    // Free plan: maximum 3 active items
    if (!isPremium && activeItemCount >= 3) {
      return res.status(403).send({
        success: false,
        message:
          "Free plan allows a maximum of 3 active items. Upgrade to Premium.",
      });
    }

    // Create item using verified Vendor ID
    const newMenuItem = {
      vendorId: req.user.id,
      itemName: itemName.trim(),
      category,
      description: description.trim(),
      price: numericPrice,
      location: location.trim(),
      images,
      status: "pending",
      createdAt: new Date(),
    };

    const result = await db.collection("menuItems").insertOne(newMenuItem);

    return res.status(201).send({
      success: true,
      message: "Menu item submitted successfully! Waiting for admin approval.",
      itemId: result.insertedId.toString(),
      status: "pending",
    });
  } catch (error) {
    console.error("Create menu item error:", error);

    return res.status(500).send({
      success: false,
      message: "Failed to create menu item.",
    });
  }
});

// Vendor: Get own menu items
app.get(
  "/vendor/menu-items",
  verifyToken,
  verifyRole("vendor"),
  async (req, res) => {
    try {
      const db = await connectDB();
      const menuItemsCollection = db.collection("menuItems");

      const items = await menuItemsCollection
        .find({
          vendorId: req.user.id,
        })
        .sort({ createdAt: -1 })
        .toArray();

      res.status(200).send({
        success: true,
        items,
      });
    } catch (error) {
      console.error("Vendor menu items fetch error:", error);

      res.status(500).send({
        success: false,
        message: "Failed to fetch your menu items.",
      });
    }
  },
);

// Vendor: Manage own menu item availability
app.patch(
  "/vendor/menu-items/:id/availability",
  verifyToken,
  verifyRole("vendor"),
  async (req, res) => {
    try {
      const db = await connectDB();
      const menuItemsCollection = db.collection("menuItems");

      const { id } = req.params;
      const { available } = req.body || {};

      if (!ObjectId.isValid(id)) {
        return res.status(400).send({
          success: false,
          message: "Invalid menu item ID.",
        });
      }

      if (typeof available !== "boolean") {
        return res.status(400).send({
          success: false,
          message: "Availability must be true or false.",
        });
      }

      const item = await menuItemsCollection.findOne({
        _id: new ObjectId(id),
        vendorId: req.user.id,
      });

      if (!item) {
        return res.status(404).send({
          success: false,
          message: "Menu item not found.",
        });
      }

      if (!["approved", "inactive"].includes(item.status)) {
        return res.status(409).send({
          success: false,
          message: "Only approved items can change availability.",
        });
      }

      const newStatus = available ? "approved" : "inactive";

      // Already in the requested state
      if (item.status === newStatus) {
        return res.status(200).send({
          success: true,
          message: `Menu item is already ${newStatus}.`,
          status: newStatus,
        });
      }

      // Check Free plan limit before reactivating an item
      if (available) {
        const expiryTime = req.user.subscriptionExpiresAt
          ? new Date(req.user.subscriptionExpiresAt).getTime()
          : 0;

        const isPremium =
          req.user.subscriptionPlan === "premium" &&
          Number.isFinite(expiryTime) &&
          expiryTime > Date.now();

        if (!isPremium) {
          const activeItems = await menuItemsCollection.countDocuments({
            vendorId: req.user.id,
            status: "approved",
          });

          if (activeItems >= 3) {
            return res.status(409).send({
              success: false,
              message:
                "Free plan allows a maximum of 3 active items. Upgrade to Premium.",
            });
          }
        }
      }

      const result = await menuItemsCollection.updateOne(
        {
          _id: new ObjectId(id),
          vendorId: req.user.id,
          status: item.status,
        },
        {
          $set: {
            status: newStatus,
          },
        },
      );

      if (result.modifiedCount === 0) {
        return res.status(409).send({
          success: false,
          message: "Menu item availability could not be updated.",
        });
      }

      res.status(200).send({
        success: true,
        message: `Menu item ${available ? "activated" : "deactivated"} successfully.`,
        status: newStatus,
      });
    } catch (error) {
      console.error("Update menu availability error:", error);

      res.status(500).send({
        success: false,
        message: "Failed to update menu availability.",
      });
    }
  },
);

// Vendor: Update own menu item
app.patch(
  "/vendor/menu-items/:id",
  verifyToken,
  verifyRole("vendor"),
  async (req, res) => {
    try {
      const db = await connectDB();
      const menuItemsCollection = db.collection("menuItems");

      const { id } = req.params;
      const { itemName, category, description, price, location, images } =
        req.body || {};

      if (!ObjectId.isValid(id)) {
        return res.status(400).send({
          success: false,
          message: "Invalid menu item ID.",
        });
      }

      // Find only the vendor's own item
      const existingItem = await menuItemsCollection.findOne({
        _id: new ObjectId(id),
        vendorId: req.user.id,
      });

      if (!existingItem) {
        return res.status(404).send({
          success: false,
          message: "Menu item not found.",
        });
      }

      const allowedCategories = [
        "Classic Pizzas",
        "Vegetarian Pizzas",
        "Meat Lovers",
        "Specialty / Gourmet Pizzas",
        "Sides & Appetizers",
        "Beverages & Desserts",
      ];

      if (
        typeof itemName !== "string" ||
        itemName.trim().length < 2 ||
        itemName.trim().length > 100
      ) {
        return res.status(400).send({
          success: false,
          message: "Item name must be between 2 and 100 characters.",
        });
      }

      if (!allowedCategories.includes(category)) {
        return res.status(400).send({
          success: false,
          message: "Invalid menu category.",
        });
      }

      if (
        typeof description !== "string" ||
        description.trim().length < 10 ||
        description.trim().length > 2000
      ) {
        return res.status(400).send({
          success: false,
          message: "Description must be between 10 and 2000 characters.",
        });
      }

      const numericPrice = Number(price);

      if (!Number.isFinite(numericPrice) || numericPrice <= 0) {
        return res.status(400).send({
          success: false,
          message: "Please provide a valid price.",
        });
      }

      if (
        typeof location !== "string" ||
        location.trim().length < 2 ||
        location.trim().length > 120
      ) {
        return res.status(400).send({
          success: false,
          message: "Please provide a valid location.",
        });
      }

      const isValidImgBBUrl = (value) => {
        try {
          const url = new URL(value);

          return (
            url.protocol === "https:" &&
            (url.hostname === "ibb.co" || url.hostname.endsWith(".ibb.co"))
          );
        } catch {
          return false;
        }
      };

      if (
        !Array.isArray(images) ||
        images.length < 1 ||
        images.length > 4 ||
        !images.every(isValidImgBBUrl)
      ) {
        return res.status(400).send({
          success: false,
          message: "Please provide 1 to 4 valid ImgBB image URLs.",
        });
      }

      // Updated menu items must be reviewed by Admin again.
      const result = await menuItemsCollection.updateOne(
        {
          _id: new ObjectId(id),
          vendorId: req.user.id,
        },
        {
          $set: {
            itemName: itemName.trim(),
            category,
            description: description.trim(),
            price: numericPrice,
            location: location.trim(),
            images,
            status: "pending",
          },
          $unset: {
            rejectionReason: "",
            reviewedAt: "",
            reviewedBy: "",
          },
        },
      );

      if (result.modifiedCount === 0) {
        return res.status(400).send({
          success: false,
          message: "No changes were made to this menu item.",
        });
      }

      const updatedItem = await menuItemsCollection.findOne({
        _id: new ObjectId(id),
        vendorId: req.user.id,
      });

      res.status(200).send({
        success: true,
        message: "Menu item updated. Waiting for admin approval.",
        item: updatedItem,
      });
    } catch (error) {
      console.error("Update vendor menu item error:", error);

      res.status(500).send({
        success: false,
        message: "Failed to update menu item.",
      });
    }
  },
);

// Vendor: Delete own menu item
app.delete(
  "/vendor/menu-items/:id",
  verifyToken,
  verifyRole("vendor"),
  async (req, res) => {
    try {
      const db = await connectDB();

      const menuItemsCollection = db.collection("menuItems");
      const ordersCollection = db.collection("orders");

      const { id } = req.params;

      if (!ObjectId.isValid(id)) {
        return res.status(400).send({
          success: false,
          message: "Invalid menu item ID.",
        });
      }

      const item = await menuItemsCollection.findOne({
        _id: new ObjectId(id),
        vendorId: req.user.id,
      });

      if (!item) {
        return res.status(404).send({
          success: false,
          message: "Menu item not found.",
        });
      }

      // Preserve existing order history
      const existingOrder = await ordersCollection.findOne({
        itemId: id,
      });

      if (existingOrder) {
        return res.status(409).send({
          success: false,
          message:
            "This item has order history and cannot be deleted. You can set it inactive instead.",
        });
      }

      const result = await menuItemsCollection.deleteOne({
        _id: new ObjectId(id),
        vendorId: req.user.id,
      });

      if (result.deletedCount === 0) {
        return res.status(404).send({
          success: false,
          message: "Menu item could not be deleted.",
        });
      }

      res.status(200).send({
        success: true,
        message: "Menu item deleted successfully.",
      });
    } catch (error) {
      console.error("Delete vendor menu item error:", error);

      res.status(500).send({
        success: false,
        message: "Failed to delete menu item.",
      });
    }
  },
);

// Vendor: Get own customer orders
app.get(
  "/vendor/orders",
  verifyToken,
  verifyRole("vendor"),
  async (req, res) => {
    try {
      const db = await connectDB();

      const ordersCollection = db.collection("orders");
      const menuItemsCollection = db.collection("menuItems");
      const usersCollection = db.collection("users");

      // Only the logged-in vendor's orders
      const orders = await ordersCollection
        .find({
          vendorId: req.user.id,
        })
        .sort({ createdAt: -1 })
        .toArray();

      if (orders.length === 0) {
        return res.status(200).send({
          success: true,
          orders: [],
        });
      }

      const itemIds = [
        ...new Set(
          orders
            .map((order) => String(order.itemId))
            .filter((id) => ObjectId.isValid(id)),
        ),
      ];

      const customerIds = [
        ...new Set(orders.map((order) => String(order.customerId))),
      ];

      const items = itemIds.length
        ? await menuItemsCollection
            .find({
              _id: {
                $in: itemIds.map((id) => new ObjectId(id)),
              },
            })
            .toArray()
        : [];

      const customerConditions = customerIds.flatMap((id) => {
        const conditions = [{ id }, { _id: id }];

        if (ObjectId.isValid(id)) {
          conditions.push({
            _id: new ObjectId(id),
          });
        }

        return conditions;
      });

      const customers = customerConditions.length
        ? await usersCollection
            .find(
              {
                $or: customerConditions,
                role: "customer",
              },
              {
                projection: {
                  name: 1,
                  email: 1,
                  image: 1,
                },
              },
            )
            .toArray()
        : [];

      const formattedOrders = orders.map((order) => {
        const item = items.find(
          (menuItem) => menuItem._id.toString() === String(order.itemId),
        );

        const customer = customers.find(
          (user) =>
            String(user.id || "") === String(order.customerId) ||
            String(user._id || "") === String(order.customerId),
        );

        return {
          ...order,
          _id: order._id.toString(),

          item: item
            ? {
                _id: item._id.toString(),
                itemName: item.itemName,
                images: item.images || [],
                price: item.price,
                category: item.category,
              }
            : null,

          customer: customer
            ? {
                name: customer.name || "Customer",
                email: customer.email || "",
                image: customer.image || "",
              }
            : null,
        };
      });

      res.status(200).send({
        success: true,
        orders: formattedOrders,
      });
    } catch (error) {
      console.error("Vendor orders fetch error:", error);

      res.status(500).send({
        success: false,
        message: "Failed to fetch customer orders.",
      });
    }
  },
);

// Admin: Get menu items by status
app.get(
  "/admin/menu-items",
  verifyToken,
  verifyRole("admin"),
  async (req, res) => {
    try {
      const db = await connectDB();
      const menuItemsCollection = db.collection("menuItems");

      const status = req.query.status || "pending";

      const allowedStatuses = [
        "pending",
        "approved",
        "rejected",
        "inactive",
        "all",
      ];

      if (!allowedStatuses.includes(status)) {
        return res.status(400).send({
          message: "Invalid menu item status",
        });
      }

      const filter = status === "all" ? {} : { status };

      const items = await menuItemsCollection
        .find(filter)
        .sort({ createdAt: -1 })
        .limit(100)
        .toArray();

      res.send(items);
    } catch (error) {
      console.error("Admin menu fetch error:", error);

      res.status(500).send({
        message: "Failed to fetch menu items",
      });
    }
  },
);

// Vendor: Accept or reject customer order
app.patch(
  "/vendor/orders/:id/status",
  verifyToken,
  verifyRole("vendor"),
  async (req, res) => {
    try {
      const db = await connectDB();
      const ordersCollection = db.collection("orders");

      const { id } = req.params;
      const { status } = req.body || {};

      if (!ObjectId.isValid(id)) {
        return res.status(400).send({
          success: false,
          message: "Invalid order ID.",
        });
      }

      if (!["accepted", "rejected"].includes(status)) {
        return res.status(400).send({
          success: false,
          message: "Order status must be accepted or rejected.",
        });
      }

      // Verify order ownership
      const order = await ordersCollection.findOne({
        _id: new ObjectId(id),
        vendorId: req.user.id,
      });

      if (!order) {
        return res.status(404).send({
          success: false,
          message: "Order not found.",
        });
      }

      // Only pending orders can be processed
      if (order.status !== "pending") {
        return res.status(409).send({
          success: false,
          message: "Only pending orders can be accepted or rejected.",
        });
      }

      const processedAt = new Date();

      const result = await ordersCollection.updateOne(
        {
          _id: new ObjectId(id),
          vendorId: req.user.id,
          status: "pending",
        },
        {
          $set: {
            status,
            updatedAt: processedAt,
          },
          $push: {
            statusHistory: { status, at: processedAt },
          },
        },
      );

      if (result.modifiedCount === 0) {
        return res.status(409).send({
          success: false,
          message: "This order has already been processed.",
        });
      }

      res.status(200).send({
        success: true,
        message: `Order ${status} successfully.`,
        status,
      });
    } catch (error) {
      console.error("Vendor order update error:", error);

      res.status(500).send({
        success: false,
        message: "Failed to update order status.",
      });
    }
  },
);

// Admin: Approve or reject a menu item
app.patch(
  "/admin/menu-items/:id/status",
  verifyToken,
  verifyRole("admin"),
  async (req, res) => {
    try {
      const db = await connectDB();

      const menuItemsCollection = db.collection("menuItems");
      const usersCollection = db.collection("users");

      const { id } = req.params;
      const { status, rejectionReason } = req.body;

      // Validate MongoDB ObjectId
      if (!ObjectId.isValid(id)) {
        return res.status(400).send({
          message: "Invalid menu item ID",
        });
      }

      // Validate status
      if (!["approved", "rejected"].includes(status)) {
        return res.status(400).send({
          message: "Status must be approved or rejected",
        });
      }

      // Validate rejection reason
      if (
        rejectionReason !== undefined &&
        (typeof rejectionReason !== "string" ||
          rejectionReason.trim().length > 500)
      ) {
        return res.status(400).send({
          message: "Rejection reason must be 500 characters or less",
        });
      }

      // Find menu item
      const item = await menuItemsCollection.findOne({
        _id: new ObjectId(id),
      });

      if (!item) {
        return res.status(404).send({
          message: "Menu item not found",
        });
      }

      // Only pending items can be reviewed
      if (item.status !== "pending") {
        return res.status(409).send({
          message: "Only pending items can be reviewed",
        });
      }

      // Check vendor's subscription and Free plan limit
      if (status === "approved") {
        const vendorId = String(item.vendorId);

        // Find the actual vendor, not the admin
        const vendorQuery = [{ id: vendorId }, { _id: vendorId }];

        if (ObjectId.isValid(vendorId)) {
          vendorQuery.push({
            _id: new ObjectId(vendorId),
          });
        }

        const vendor = await usersCollection.findOne({
          $or: vendorQuery,
        });

        if (!vendor) {
          return res.status(404).send({
            message: "Vendor not found",
          });
        }

        const expiry = vendor.subscriptionExpiresAt
          ? new Date(vendor.subscriptionExpiresAt).getTime()
          : 0;

        const isPremium =
          vendor.subscriptionPlan === "premium" && expiry > Date.now();

        // Free vendors can have a maximum of 3 approved items
        if (!isPremium) {
          const activeItems = await menuItemsCollection.countDocuments({
            vendorId: item.vendorId,
            status: "approved",
          });

          if (activeItems >= 3) {
            return res.status(409).send({
              message:
                "This vendor has reached the Free plan limit of 3 active menu items.",
            });
          }
        }
      }

      // Prepare update fields
      const updateFields = {
        status,
        reviewedAt: new Date(),
        reviewedBy: req.user.id,
      };

      if (status === "rejected" && rejectionReason?.trim()) {
        updateFields.rejectionReason = rejectionReason.trim();
      }

      const updateOperation = {
        $set: updateFields,
        $unset: {
          rejectionReason: "",
        },
      };

      // Preserve rejection reason only when rejecting with a reason
      if (status === "rejected" && rejectionReason?.trim()) {
        delete updateOperation.$unset;
      }

      // Update only if the item is still pending
      const result = await menuItemsCollection.updateOne(
        {
          _id: new ObjectId(id),
          status: "pending",
        },
        updateOperation,
      );

      if (result.modifiedCount === 0) {
        return res.status(409).send({
          message: "This menu item has already been reviewed",
        });
      }

      // Get updated item
      const updatedItem = await menuItemsCollection.findOne({
        _id: new ObjectId(id),
      });

      res.send({
        message: `Menu item ${status} successfully`,
        item: updatedItem,
      });
    } catch (error) {
      console.error("Admin menu review error:", error);

      res.status(500).send({
        message: "Failed to update menu item status",
      });
    }
  },
);

// Admin: List registered users (search by name/email, filter by role)
app.get(
  "/admin/users",
  verifyToken,
  verifyRole("admin"),
  async (req, res) => {
    try {
      const search = req.query.search ?? "";
      const role = req.query.role ?? "";

      if (typeof search !== "string" || typeof role !== "string") {
        return res.status(400).send({
          success: false,
          message: "Invalid search or role filter.",
        });
      }

      const allowedRoles = ["customer", "vendor", "admin"];
      const trimmedRole = role.trim().toLowerCase();
      const trimmedSearch = search.trim();

      if (trimmedRole && !allowedRoles.includes(trimmedRole)) {
        return res.status(400).send({
          success: false,
          message: "Invalid role filter.",
        });
      }

      const db = await connectDB();
      const usersCollection = db.collection("users");

      const escapeRegex = (value) =>
        value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

      const conditions = [];

      if (trimmedRole) {
        conditions.push({ role: trimmedRole });
      }

      if (trimmedSearch) {
        const searchRegex = {
          $regex: escapeRegex(trimmedSearch),
          $options: "i",
        };
        conditions.push({
          $or: [{ name: searchRegex }, { email: searchRegex }],
        });
      }

      const query =
        conditions.length === 0 ? {} : { $and: conditions };

      const users = await usersCollection
        .find(query, {
          projection: {
            name: 1,
            email: 1,
            image: 1,
            emailVerified: 1,
            role: 1,
            isBlocked: 1,
            businessName: 1,
            subscriptionPlan: 1,
            subscriptionExpiresAt: 1,
            createdAt: 1,
            updatedAt: 1,
          },
        })
        .sort({ createdAt: -1 })
        .toArray();

      const formattedUsers = users.map((user) => ({
        _id: user._id?.toString() || user.id || null,
        id: user.id || user._id?.toString() || null,
        name: user.name || "",
        email: user.email || "",
        image: user.image || "",
        emailVerified: user.emailVerified === true,
        role: user.role || "",
        isBlocked: user.isBlocked === true,
        businessName: user.businessName || "",
        subscriptionPlan: user.subscriptionPlan || "free",
        subscriptionExpiresAt: user.subscriptionExpiresAt || null,
        createdAt: user.createdAt || null,
        updatedAt: user.updatedAt || null,
      }));

      res.status(200).send({
        success: true,
        users: formattedUsers,
      });
    } catch (error) {
      console.error("Admin users fetch error:", error);

      res.status(500).send({
        success: false,
        message: "Failed to load users.",
      });
    }
  },
);

// Admin: List subscription transactions (read-only)
app.get(
  "/admin/transactions",
  verifyToken,
  verifyRole("admin"),
  async (req, res) => {
    try {
      const db = await connectDB();
      const transactionsCollection = db.collection("transactions");
      const usersCollection = db.collection("users");

      const transactions = await transactionsCollection
        .find({})
        .sort({ createdAt: -1 })
        .toArray();

      if (transactions.length === 0) {
        return res.status(200).send({
          success: true,
          transactions: [],
        });
      }

      const vendorIds = [
        ...new Set(
          transactions
            .map((transaction) => String(transaction.vendorId || ""))
            .filter(Boolean),
        ),
      ];

      // Support Better Auth string IDs and ObjectId IDs
      const vendorConditions = vendorIds.flatMap((id) => {
        const conditions = [{ id }, { _id: id }];

        if (ObjectId.isValid(id)) {
          conditions.push({
            _id: new ObjectId(id),
          });
        }

        return conditions;
      });

      const vendors = vendorConditions.length
        ? await usersCollection
            .find(
              { $or: vendorConditions },
              {
                projection: {
                  name: 1,
                  email: 1,
                  image: 1,
                  businessName: 1,
                  subscriptionPlan: 1,
                  subscriptionExpiresAt: 1,
                },
              },
            )
            .toArray()
        : [];

      const formattedTransactions = transactions.map((transaction) => {
        const vendorId = String(transaction.vendorId || "");

        const vendor = vendors.find(
          (user) =>
            String(user.id || "") === vendorId ||
            String(user._id || "") === vendorId,
        );

        return {
          _id: transaction._id?.toString() || null,
          vendorId: vendorId || null,

          vendor: vendor
            ? {
                name: vendor.name || "Vendor",
                email: vendor.email || "",
                image: vendor.image || "",
                businessName: vendor.businessName || vendor.name || "",
                subscriptionPlan: hasActivePremiumSubscription(vendor)
                  ? "premium"
                  : "free",
              }
            : null,

          plan: transaction.plan || "",
          amount: Number(transaction.amount) || 0,
          currency: transaction.currency || "usd",
          status: transaction.status || "",
          stripeInvoiceId: transaction.stripeInvoiceId || null,
          stripeSubscriptionId: transaction.stripeSubscriptionId || null,
          stripeSessionId: transaction.stripeSessionId || null,
          createdAt: transaction.createdAt || null,
        };
      });

      res.status(200).send({
        success: true,
        transactions: formattedTransactions,
      });
    } catch (error) {
      console.error("Admin transactions fetch error:", error);

      res.status(500).send({
        success: false,
        message: "Failed to load transactions.",
      });
    }
  },
);

// Dashboard: Get role-based overview statistics
app.get("/dashboard/overview", verifyToken, async (req, res) => {
  try {
    const db = await connectDB();

    const usersCollection = db.collection("users");
    const menuItemsCollection = db.collection("menuItems");
    const ordersCollection = db.collection("orders");
    const transactionsCollection = db.collection("transactions");

    const userId = req.user.id;
    const role = String(req.user.role).toLowerCase();

    // Vendor Dashboard Statistics
    if (role === "vendor") {
      const [totalMenuItems, activeMenuItems, pendingOrders, acceptedOrders] =
        await Promise.all([
          menuItemsCollection.countDocuments({
            vendorId: userId,
          }),

          menuItemsCollection.countDocuments({
            vendorId: userId,
            status: "approved",
          }),

          ordersCollection.countDocuments({
            vendorId: userId,
            status: "pending",
          }),

          ordersCollection.countDocuments({
            vendorId: userId,
            status: "accepted",
          }),
        ]);

      return res.status(200).send({
        success: true,
        role,
        stats: {
          totalMenuItems,
          activeMenuItems,
          pendingOrders,
          acceptedOrders,
          subscriptionPlan: req.user.subscriptionPlan || "free",
          subscriptionExpiresAt: req.user.subscriptionExpiresAt || null,
        },
      });
    }

    // Customer Dashboard Statistics
    if (role === "customer") {
      const [
        totalOrders,
        pendingOrders,
        acceptedOrders,
        rejectedOrders,
        cancelledOrders,
      ] = await Promise.all([
        ordersCollection.countDocuments({
          customerId: userId,
        }),

        ordersCollection.countDocuments({
          customerId: userId,
          status: "pending",
        }),

        ordersCollection.countDocuments({
          customerId: userId,
          status: "accepted",
        }),

        ordersCollection.countDocuments({
          customerId: userId,
          status: "rejected",
        }),

        ordersCollection.countDocuments({
          customerId: userId,
          status: "cancelled",
        }),
      ]);

      return res.status(200).send({
        success: true,
        role,
        stats: {
          totalOrders,
          pendingOrders,
          acceptedOrders,
          rejectedOrders,
          cancelledOrders,
        },
      });
    }

    // Admin Dashboard Statistics
    if (role === "admin") {
      const [
        totalUsers,
        totalVendors,
        totalCustomers,
        totalMenuItems,
        pendingMenuItems,
        totalTransactions,
      ] = await Promise.all([
        usersCollection.countDocuments({}),

        usersCollection.countDocuments({
          role: "vendor",
        }),

        usersCollection.countDocuments({
          role: "customer",
        }),

        menuItemsCollection.countDocuments({}),

        menuItemsCollection.countDocuments({
          status: "pending",
        }),

        transactionsCollection.countDocuments({}),
      ]);

      return res.status(200).send({
        success: true,
        role,
        stats: {
          totalUsers,
          totalVendors,
          totalCustomers,
          totalMenuItems,
          pendingMenuItems,
          totalTransactions,
        },
      });
    }

    return res.status(403).send({
      success: false,
      message: "You are not authorized to access dashboard statistics.",
    });
  } catch (error) {
    console.error("Dashboard overview error:", error);

    res.status(500).send({
      success: false,
      message: "Failed to load dashboard statistics.",
    });
  }
});

// Verify authenticated user
app.get("/auth/me", verifyToken, (req, res) => {
  res.send({
    success: true,
    message: "JWT verified successfully!",
    user: req.user,
  });
});

// Vendor-only test route
app.get("/auth/vendor-check", verifyToken, verifyRole("vendor"), (req, res) => {
  res.send({
    success: true,
    message: "Vendor authorization successful!",
    user: req.user,
  });
});

// Vendor: Get current subscription details
app.get(
  "/vendor/subscription",
  verifyToken,
  verifyRole("vendor"),
  async (req, res) => {
    try {
      const db = await connectDB();
      const usersCollection = db.collection("users");

      const vendor = await usersCollection.findOne(
        getVendorFilter(req.user.id),
      );

      if (!vendor) {
        return res.status(404).send({
          success: false,
          message: "Vendor account not found.",
        });
      }

      const expiryTime = vendor.subscriptionExpiresAt
        ? new Date(vendor.subscriptionExpiresAt).getTime()
        : 0;

      const isPremiumActive =
        vendor.subscriptionPlan === "premium" &&
        Number.isFinite(expiryTime) &&
        expiryTime > Date.now();

      res.status(200).send({
        success: true,
        subscription: {
          plan: isPremiumActive ? "premium" : "free",
          expiresAt: vendor.subscriptionExpiresAt || null,
          status: vendor.stripeSubscriptionStatus || null,
          cancelAtPeriodEnd: vendor.subscriptionCancelAtPeriodEnd === true,
          canCancel:
            isPremiumActive &&
            Boolean(vendor.stripeSubscriptionId) &&
            vendor.subscriptionCancelAtPeriodEnd !== true,
        },
      });
    } catch (error) {
      console.error("Get vendor subscription error:", error);

      res.status(500).send({
        success: false,
        message: "Failed to load subscription details.",
      });
    }
  },
);

// Vendor: Cancel Premium subscription at period end
app.patch(
  "/vendor/subscription/cancel",
  verifyToken,
  verifyRole("vendor"),
  async (req, res) => {
    try {
      const db = await connectDB();
      const usersCollection = db.collection("users");

      const vendor = await usersCollection.findOne(
        getVendorFilter(req.user.id),
      );

      if (!vendor || !vendor.stripeSubscriptionId) {
        return res.status(404).send({
          success: false,
          message: "No Stripe subscription was found.",
        });
      }

      const subscription = await stripe.subscriptions.retrieve(
        vendor.stripeSubscriptionId,
      );

      // Verify subscription ownership and plan
      if (
        subscription.metadata?.userId !== req.user.id ||
        subscription.metadata?.role !== "vendor" ||
        subscription.metadata?.plan !== "premium" ||
        !hasExpectedPrice(subscription)
      ) {
        return res.status(403).send({
          success: false,
          message: "You cannot manage this subscription.",
        });
      }

      if (
        ["canceled", "unpaid", "incomplete_expired"].includes(
          subscription.status,
        )
      ) {
        return res.status(409).send({
          success: false,
          message: "This subscription is no longer active.",
        });
      }

      if (subscription.cancel_at_period_end) {
        return res.status(200).send({
          success: true,
          message: "Cancellation is already scheduled.",
        });
      }

      // Schedule cancellation at the end of the current period
      const updatedSubscription = await stripe.subscriptions.update(
        subscription.id,
        {
          cancel_at_period_end: true,
        },
      );

      const subscriptionExpiresAt = getSubscriptionExpiry(updatedSubscription);

      await usersCollection.updateOne(
        {
          ...getVendorFilter(req.user.id),
          stripeSubscriptionId: subscription.id,
        },
        {
          $set: {
            stripeSubscriptionStatus: updatedSubscription.status,
            subscriptionCancelAtPeriodEnd: true,
            ...(subscriptionExpiresAt ? { subscriptionExpiresAt } : {}),
            updatedAt: new Date(),
          },
        },
      );

      return res.status(200).send({
        success: true,
        message:
          "Your Premium subscription will be cancelled at the end of the current billing period.",
        expiresAt: subscriptionExpiresAt,
      });
    } catch (error) {
      console.error("Cancel subscription error:", error);

      return res.status(500).send({
        success: false,
        message: "Failed to cancel subscription.",
      });
    }
  },
);

const startServer = async () => {
  try {
    const db = await connectDB();

    // Create the invoice idempotency index once at startup,
    // not on every incoming Stripe webhook request.
    await db.collection("transactions").createIndex(
      { stripeInvoiceId: 1 },
      {
        unique: true,
        partialFilterExpression: {
          stripeInvoiceId: { $type: "string" },
        },
      },
    );

    app.listen(port, () => {
      console.log(`PizzaHub server running on port ${port}`);
    });
  } catch (error) {
    console.error("Server startup failed:", error);
    process.exit(1);
  }
};

startServer();
