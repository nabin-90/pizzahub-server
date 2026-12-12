
import express from "express";
import cors from "cors";
import "dotenv/config";

import { connectDB } from "./config/db.js";

const app = express();

app.use(
  cors({
    origin: process.env.CLIENT_URL,
  })
);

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

const startServer = async () => {
  try {
    await connectDB();

    app.listen(port, () => {
      console.log(`PizzaHub server running on port ${port}`);
    });
  } catch (error) {
    console.error("Server startup failed:", error);
    process.exit(1);
  }
};

startServer();
