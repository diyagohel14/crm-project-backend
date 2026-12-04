// middleware/uploadMiddleware.js
//
// Single in-memory Excel upload for import endpoints. The file never touches the disk;
// its contents are checked again (ZIP signature, workbook structure) by the importer.

import multer from "multer";
import path from "node:path";
import { MAX_IMPORT_FILE_BYTES } from "../services/itemImportExportService.js";

const excelUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMPORT_FILE_BYTES, files: 1, fields: 10, parts: 12, fieldSize: 1024 },
  fileFilter(req, file, cb) {
    if (path.extname(file.originalname || "").toLowerCase() !== ".xlsx") {
      return cb(Object.assign(new Error("Only Excel .xlsx files are supported"), { code: "INVALID_FILE_TYPE" }));
    }
    cb(null, true);
  },
});

/** Accepts one .xlsx file in the multipart field `fieldName` and answers upload errors in JSON. */
export function uploadExcelFile(fieldName = "file") {
  const handler = excelUpload.single(fieldName);
  return (req, res, next) => {
    handler(req, res, (err) => {
      if (!err) return next();
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({ success: false, error: `The file is larger than ${MAX_IMPORT_FILE_BYTES / 1024 / 1024} MB` });
      }
      if (err.code === "LIMIT_UNEXPECTED_FILE" || err.code === "LIMIT_FILE_COUNT") {
        return res.status(400).json({ success: false, error: `Upload exactly one file, in the form field '${fieldName}'` });
      }
      if (err.code === "INVALID_FILE_TYPE") return res.status(400).json({ success: false, error: err.message });
      if (err instanceof multer.MulterError) return res.status(400).json({ success: false, error: `Upload failed: ${err.message}` });
      return next(err);
    });
  };
}
