
import { createRemoteJWKSet, jwtVerify } from "jose";
import { ObjectId } from "mongodb";
import { connectDB } from "../config/db.js";

const clientURL = process.env.CLIENT_URL?.replace(/\/+$/, "");

if (!clientURL) {
  throw new Error("CLIENT_URL is missing from server .env");
}

// Better Auth JWKS endpoint
const JWKS = createRemoteJWKSet(
  new URL(`${clientURL}/api/auth/jwks`)
);

export const verifyToken = async (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader?.startsWith("Bearer ")) {
    return res.status(401).send({
      success: false,
      message: "Unauthorized access. Token is required.",
    });
  }

  const token = authHeader.slice(7).trim();

  if (!token) {
    return res.status(401).send({
      success: false,
      message: "Token is missing.",
    });
  }

  let payload;

  try {
    const result = await jwtVerify(token, JWKS, {
      issuer: clientURL,
      audience: clientURL,
      algorithms: ["EdDSA"],
    });

    payload = result.payload;
  } catch (error) {
    console.error("JWT verification failed:", error.code || error.name);

    return res.status(401).send({
      success: false,
      message: "Invalid or expired token.",
    });
  }

  const userId = payload.sub;

  if (typeof userId !== "string" || !userId) {
    return res.status(401).send({
      success: false,
      message: "Invalid user identity.",
    });
  }

  try {
    const db = await connectDB();

    const userConditions = [
      { id: userId },
      { _id: userId },
    ];

    if (ObjectId.isValid(userId)) {
      userConditions.push({
        _id: new ObjectId(userId),
      });
    }

    const user = await db.collection("users").findOne({
      $or: userConditions,
    });

    if (!user) {
      return res.status(401).send({
        success: false,
        message: "User account not found.",
      });
    }

    if (user.isBlocked === true) {
      return res.status(403).send({
        success: false,
        message: "Your account has been blocked.",
      });
    }

    // Always use current database information
    req.user = {
      id: user.id || user._id?.toString() || userId,
      name: user.name,
      email: user.email,
      role: user.role,
      isBlocked: user.isBlocked === true,
      subscriptionPlan: user.subscriptionPlan || "free",
      subscriptionExpiresAt: user.subscriptionExpiresAt || null,
    };

    next();
  } catch (error) {
    console.error("User verification failed:", error.message);

    return res.status(500).send({
      success: false,
      message: "Unable to verify user account.",
    });
  }
};
