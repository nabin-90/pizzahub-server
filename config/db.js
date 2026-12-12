
import { MongoClient } from "mongodb";

const uri = process.env.MONGODB_URI;
const dbName = process.env.DB_NAME || "pizzahub";

if (!uri) {
  throw new Error("MONGODB_URI is missing from environment variables");
}

const client = new MongoClient(uri);

let db;

const connectDB = async () => {
  if (db) return db;

  await client.connect();
  db = client.db(dbName);

  console.log("MongoDB connected successfully!");

  return db;
};

export { connectDB };
