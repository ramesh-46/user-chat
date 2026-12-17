const { createClient } = require("@supabase/supabase-js");
const path = require("path");
const crypto = require("crypto");
const mongoose = require("mongoose");

const MAX_FILE_SIZE = 100 * 1024 * 1024;
const BUCKET = process.env.SUPABASE_STORAGE_BUCKET || "chat-media";
let client;

function getClient() {
  if (client) return client;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    const error = new Error("Supabase media storage is not configured. Set SUPABASE_URL and SUPABASE_SECRET_KEY in the backend environment.");
    error.code = "MEDIA_STORAGE_NOT_CONFIGURED";
    throw error;
  }
  client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
  return client;
}

function safeSegment(value) {
  return String(value || "unknown").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 100);
}

async function verifyStorageConnection() {
  const supabase = getClient();
  const { data, error } = await supabase.storage.getBucket(BUCKET);
  if (error) {
    const connectionError = new Error(error.message || "Unable to access the configured Supabase bucket.");
    connectionError.code = error.statusCode || error.status || "SUPABASE_BUCKET_CHECK_FAILED";
    throw connectionError;
  }
  if (!data?.id) throw new Error("Supabase responded, but the configured storage bucket was not found.");
  return { connected: true, bucket: BUCKET };
}

async function uploadMedia(file, folder, fallback = {}) {
  if (!file?.buffer || !file.mimetype) throw new Error("A valid media file is required.");
  if (file.size > MAX_FILE_SIZE) {
    const error = new Error("File is too large (100 MB maximum).");
    error.code = "LIMIT_FILE_SIZE";
    throw error;
  }

  const ext = path.extname(file.originalname || "").toLowerCase().replace(/[^.a-z0-9]/g, "").slice(0, 12);
  const safeFolder = String(folder || "uploads").split("/").map(safeSegment).join("/");
  const objectPath = `${safeFolder}/${Date.now()}-${crypto.randomUUID()}${ext}`;
  let storage;
  let lastError;
  try { storage = getClient().storage.from(BUCKET); } catch (error) { lastError = error; }

  // Retry transient network / rate-limit / server errors without ever storing
  // media binaries in MongoDB or falling back to Render's temporary disk.
  for (let attempt = 1; storage && attempt <= 3; attempt += 1) {
    try {
      const { data, error } = await storage.upload(objectPath, file.buffer, {
        contentType: file.mimetype,
        cacheControl: "3600",
        upsert: false,
      });
      if (!error && data?.path) {
        return { path: data.path, provider: "supabase", bucket: BUCKET, size: file.size, mime: file.mimetype };
      }
      lastError = error || new Error("Storage did not confirm the uploaded file.");
      const status = Number(lastError.statusCode || lastError.status || 0);
      const retryable = !status || status === 408 || status === 429 || status >= 500;
      if (!retryable || attempt === 3) break;
    } catch (error) {
      lastError = error;
      if (attempt === 3) break;
    }
    await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
  }

  if (fallback.fileId && fallback.bucketName) {
    try {
      if (!mongoose.connection.db || mongoose.connection.readyState !== 1) throw new Error("MongoDB is not connected");
      const id = new mongoose.Types.ObjectId(String(fallback.fileId));
      const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: fallback.bucketName });
      await new Promise((resolve, reject) => {
        const stream = bucket.openUploadStreamWithId(id, file.originalname || "attachment", { contentType: file.mimetype || "application/octet-stream" });
        stream.once("error", reject);
        stream.once("finish", resolve);
        stream.end(file.buffer);
      });
      console.warn("[MEDIA_STORAGE] Supabase unavailable; saved attachment to MongoDB GridFS.");
      return { path: String(id), provider: "gridfs", bucket: fallback.bucketName, size: file.size, mime: file.mimetype };
    } catch (fallbackError) {
      fallbackError.message = "Supabase and MongoDB media fallback both failed: " + fallbackError.message;
      throw fallbackError;
    }
  }
  const uploadError = new Error("Supabase upload failed: " + (lastError?.message || "Unknown storage error"));
  uploadError.code = lastError?.statusCode || lastError?.status || "SUPABASE_UPLOAD_FAILED";
  throw uploadError;
}

async function deleteMedia(objectPath) {
  if (!objectPath || typeof objectPath !== "string") return;
  const { error } = await getClient().storage.from(BUCKET).remove([objectPath]);
  if (error) throw new Error(`Supabase media delete failed: ${error.message}`);
}

async function createMediaUrl(objectPath, expiresIn = 300) {
  if (!objectPath || typeof objectPath !== "string") throw new Error("Invalid media storage path.");
  const { data, error } = await getClient().storage.from(BUCKET).createSignedUrl(objectPath, expiresIn);
  if (error || !data?.signedUrl) throw new Error(`Unable to create media URL: ${error?.message || "No signed URL returned"}`);
  return data.signedUrl;
}

module.exports = { uploadMedia, createMediaUrl, deleteMedia, verifyStorageConnection };
