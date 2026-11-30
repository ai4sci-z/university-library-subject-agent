import { createHash } from "node:crypto";
import { basename, extname } from "node:path";
import { z } from "zod";

export const RESEARCH_IMAGE_CONTRACT_VERSION = "research-image-v1" as const;
export const RESEARCH_IMAGE_MAX_BYTES = 25 * 1_024 * 1_024;
export const RESEARCH_IMAGE_MAX_WIDTH = 20_000;
export const RESEARCH_IMAGE_MAX_HEIGHT = 20_000;
export const RESEARCH_IMAGE_MAX_PIXELS = 40_000_000;

export const RESEARCH_IMAGE_SANITIZATION_POLICY = Object.freeze({
  version: "research-image-sanitizer-policy-v1",
  rawUploadDisposition: "blocked_before_persist_or_model",
  requiredSteps: [
    "decode_in_resource_limited_worker",
    "apply_exif_orientation",
    "strip_all_metadata_and_embedded_profiles",
    "reencode_as_static_image",
    "decode_and_reinspect_sanitized_output",
    "persist_sanitized_bytes_only"
  ]
} as const);

export const RESEARCH_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export type ResearchImageMimeType = (typeof RESEARCH_IMAGE_MIME_TYPES)[number];
export type ResearchImageFormat = "png" | "jpeg" | "webp";

export type ResearchImageContractErrorCode =
  | "invalid_filename"
  | "unsupported_mime"
  | "mime_mismatch"
  | "invalid_content"
  | "truncated_content"
  | "unsupported_animation"
  | "dimension_limit"
  | "pixel_limit"
  | "metadata_not_stripped"
  | "invalid_page"
  | "invalid_model_output";

export class ResearchImageContractError extends Error {
  constructor(public readonly code: ResearchImageContractErrorCode, message: string) {
    super(message);
    this.name = "ResearchImageContractError";
  }
}

export interface ResearchImageUploadPreflight {
  contractVersion: typeof RESEARCH_IMAGE_CONTRACT_VERSION;
  sourceSha256: string;
  byteSize: number;
  mimeType: ResearchImageMimeType;
  detectedFormat: ResearchImageFormat;
  encodedWidth: number;
  encodedHeight: number;
  displayWidth: number;
  displayHeight: number;
  pixelCount: number;
  exifOrientation: number;
  metadataKinds: Array<"container_metadata" | "exif" | "icc_profile" | "text_metadata">;
  validationScope: "container_structure_and_dimensions_only";
  sanitization: {
    required: true;
    policyVersion: typeof RESEARCH_IMAGE_SANITIZATION_POLICY.version;
    state: "blocked_pending_isolated_decode_and_reencode";
    rawBytesMayBePersisted: false;
    rawBytesMayBeSentToModel: false;
  };
}

const researchImageMetadataKindSchema = z.enum(["container_metadata", "exif", "icc_profile", "text_metadata"]);

export const researchImageUploadPreflightSchema = z.object({
  contractVersion: z.literal(RESEARCH_IMAGE_CONTRACT_VERSION),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  byteSize: z.number().int().positive().max(RESEARCH_IMAGE_MAX_BYTES),
  mimeType: z.enum(RESEARCH_IMAGE_MIME_TYPES),
  detectedFormat: z.enum(["png", "jpeg", "webp"]),
  encodedWidth: z.number().int().positive().max(RESEARCH_IMAGE_MAX_WIDTH),
  encodedHeight: z.number().int().positive().max(RESEARCH_IMAGE_MAX_HEIGHT),
  displayWidth: z.number().int().positive().max(RESEARCH_IMAGE_MAX_WIDTH),
  displayHeight: z.number().int().positive().max(RESEARCH_IMAGE_MAX_HEIGHT),
  pixelCount: z.number().int().positive().max(RESEARCH_IMAGE_MAX_PIXELS),
  exifOrientation: z.number().int().min(1).max(8),
  metadataKinds: z.array(researchImageMetadataKindSchema).max(4),
  validationScope: z.literal("container_structure_and_dimensions_only"),
  sanitization: z.object({
    required: z.literal(true),
    policyVersion: z.literal(RESEARCH_IMAGE_SANITIZATION_POLICY.version),
    state: z.literal("blocked_pending_isolated_decode_and_reencode"),
    rawBytesMayBePersisted: z.literal(false),
    rawBytesMayBeSentToModel: z.literal(false)
  }).strict()
}).strict().superRefine((value, context) => {
  if (value.encodedWidth * value.encodedHeight !== value.pixelCount) {
    context.addIssue({ code: "custom", message: "source pixelCount 与编码尺寸不一致" });
  }
  const swapsAxes = value.exifOrientation >= 5 && value.exifOrientation <= 8;
  if (value.displayWidth !== (swapsAxes ? value.encodedHeight : value.encodedWidth)
    || value.displayHeight !== (swapsAxes ? value.encodedWidth : value.encodedHeight)) {
    context.addIssue({ code: "custom", message: "source display 尺寸与 EXIF 方向不一致" });
  }
  const expectedMime = value.detectedFormat === "png" ? "image/png"
    : value.detectedFormat === "jpeg" ? "image/jpeg" : "image/webp";
  if (value.mimeType !== expectedMime) context.addIssue({ code: "custom", message: "source 格式与 MIME 不一致" });
  if (new Set(value.metadataKinds).size !== value.metadataKinds.length) {
    context.addIssue({ code: "custom", message: "source metadataKinds 不能重复" });
  }
});

interface ParsedImageHeader {
  format: ResearchImageFormat;
  mimeType: ResearchImageMimeType;
  width: number;
  height: number;
  orientation: number;
  metadataKinds: Set<ResearchImageUploadPreflight["metadataKinds"][number]>;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, stableValue(item)]));
  }
  return value;
}

function stableJson(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

function assertSafeFilename(filename: string): string {
  const value = filename.trim();
  if (!value || value !== basename(value) || value.includes("\0") || value === "." || value === "..") {
    throw new ResearchImageContractError("invalid_filename", "图片文件名无效或包含路径信息");
  }
  return value.slice(0, 255);
}

function normalizedMime(value: string): string {
  return value.split(";", 1)[0]!.trim().toLowerCase();
}

function mimeFromFilename(filename: string): ResearchImageMimeType | null {
  const extension = extname(filename).toLowerCase();
  if (extension === ".png") return "image/png";
  if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  if (extension === ".webp") return "image/webp";
  return null;
}

function looksLikeActiveText(bytes: Buffer): boolean {
  const prefix = bytes.subarray(0, Math.min(bytes.length, 1_024)).toString("utf8")
    .replace(/^\uFEFF/, "").trimStart().toLowerCase();
  return prefix.startsWith("<svg") || prefix.startsWith("<?xml") || prefix.startsWith("<!doctype html")
    || prefix.startsWith("<html") || prefix.startsWith("<script");
}

function readUInt24LE(bytes: Buffer, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16);
}

function crc32(bytes: Buffer): number {
  let crc = 0xffff_ffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb8_8320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffff_ffff) >>> 0;
}

function parsePng(bytes: Buffer): ParsedImageHeader {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (bytes.length < signature.length || !bytes.subarray(0, 8).equals(signature)) {
    throw new ResearchImageContractError("invalid_content", "PNG magic bytes 无效");
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let chunkIndex = 0;
  let sawIdat = false;
  let sawIend = false;
  const metadataKinds = new Set<ResearchImageUploadPreflight["metadataKinds"][number]>();
  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) {
      throw new ResearchImageContractError("truncated_content", "PNG chunk header 被截断");
    }
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (!Number.isSafeInteger(end) || end > bytes.length) {
      throw new ResearchImageContractError("truncated_content", "PNG chunk 长度越界");
    }
    const type = bytes.subarray(offset + 4, offset + 8).toString("ascii");
    if (!/^[A-Za-z]{4}$/.test(type)) {
      throw new ResearchImageContractError("invalid_content", "PNG chunk 类型无效");
    }
    const expectedCrc = bytes.readUInt32BE(offset + 8 + length);
    const actualCrc = crc32(bytes.subarray(offset + 4, offset + 8 + length));
    if (expectedCrc !== actualCrc) {
      throw new ResearchImageContractError("invalid_content", `PNG ${type} chunk CRC 无效`);
    }
    if (chunkIndex === 0 && (type !== "IHDR" || length !== 13)) {
      throw new ResearchImageContractError("invalid_content", "PNG 首个 chunk 必须是 13 字节 IHDR");
    }
    if (type === "IHDR") {
      if (chunkIndex !== 0 || width !== 0) {
        throw new ResearchImageContractError("invalid_content", "PNG 只能包含一个首位 IHDR");
      }
      width = bytes.readUInt32BE(offset + 8);
      height = bytes.readUInt32BE(offset + 12);
    } else if (type === "IDAT") {
      sawIdat = true;
    } else if (type === "IEND") {
      if (length !== 0 || !sawIdat || end !== bytes.length) {
        throw new ResearchImageContractError("invalid_content", "PNG IEND 次序、长度或尾随字节无效");
      }
      sawIend = true;
    } else if (type === "acTL" || type === "fcTL" || type === "fdAT") {
      throw new ResearchImageContractError("unsupported_animation", "首个图片附件切片不接受 APNG 动画");
    } else if (["eXIf", "iTXt", "tEXt", "zTXt", "iCCP", "tIME"].includes(type)) {
      metadataKinds.add(type === "eXIf" ? "exif" : type === "iCCP" ? "icc_profile" : "text_metadata");
    }
    offset = end;
    chunkIndex += 1;
    if (sawIend) break;
  }
  if (!width || !height || !sawIdat || !sawIend) {
    throw new ResearchImageContractError("invalid_content", "PNG 缺少必要的 IHDR、IDAT 或 IEND");
  }
  return { format: "png", mimeType: "image/png", width, height, orientation: 1, metadataKinds };
}

function parseExifOrientation(payload: Buffer): number {
  if (payload.length < 14 || payload.subarray(0, 6).toString("latin1") !== "Exif\0\0") {
    throw new ResearchImageContractError("invalid_content", "JPEG EXIF 容器无效");
  }
  const tiff = 6;
  const byteOrder = payload.subarray(tiff, tiff + 2).toString("ascii");
  const littleEndian = byteOrder === "II";
  if (!littleEndian && byteOrder !== "MM") {
    throw new ResearchImageContractError("invalid_content", "JPEG EXIF 字节序无效");
  }
  const read16 = (offset: number): number => littleEndian ? payload.readUInt16LE(offset) : payload.readUInt16BE(offset);
  const read32 = (offset: number): number => littleEndian ? payload.readUInt32LE(offset) : payload.readUInt32BE(offset);
  if (read16(tiff + 2) !== 42) throw new ResearchImageContractError("invalid_content", "JPEG EXIF TIFF magic 无效");
  const ifdOffset = read32(tiff + 4);
  const ifd = tiff + ifdOffset;
  if (ifd < tiff + 8 || ifd + 2 > payload.length) {
    throw new ResearchImageContractError("truncated_content", "JPEG EXIF IFD 越界");
  }
  const count = read16(ifd);
  if (ifd + 2 + count * 12 > payload.length) {
    throw new ResearchImageContractError("truncated_content", "JPEG EXIF entry 越界");
  }
  let orientation = 1;
  let orientationSeen = false;
  for (let index = 0; index < count; index += 1) {
    const entry = ifd + 2 + index * 12;
    if (read16(entry) !== 0x0112) continue;
    if (orientationSeen || read16(entry + 2) !== 3 || read32(entry + 4) !== 1) {
      throw new ResearchImageContractError("invalid_content", "JPEG EXIF orientation entry 无效或重复");
    }
    orientation = read16(entry + 8);
    if (orientation < 1 || orientation > 8) {
      throw new ResearchImageContractError("invalid_content", "JPEG EXIF orientation 不在 1..8");
    }
    orientationSeen = true;
  }
  return orientation;
}

const JPEG_SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function parseJpeg(bytes: Buffer): ParsedImageHeader {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new ResearchImageContractError("invalid_content", "JPEG SOI magic bytes 无效");
  }
  if (bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) {
    throw new ResearchImageContractError("truncated_content", "JPEG 缺少终止 EOI 或包含尾随载荷");
  }
  let offset = 2;
  let width = 0;
  let height = 0;
  let orientation = 1;
  let exifSeen = false;
  let sawSos = false;
  const metadataKinds = new Set<ResearchImageUploadPreflight["metadataKinds"][number]>();
  while (offset < bytes.length - 2) {
    if (bytes[offset] !== 0xff) {
      throw new ResearchImageContractError("invalid_content", "JPEG marker 边界无效");
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) throw new ResearchImageContractError("truncated_content", "JPEG marker 被截断");
    const marker = bytes[offset++]!;
    if (marker === 0xda) {
      if (offset + 2 > bytes.length) throw new ResearchImageContractError("truncated_content", "JPEG SOS 长度被截断");
      const length = bytes.readUInt16BE(offset);
      if (length < 2 || offset + length > bytes.length - 2) {
        throw new ResearchImageContractError("truncated_content", "JPEG SOS 长度越界");
      }
      sawSos = true;
      break;
    }
    if (marker === 0xd9) break;
    if (marker === 0x00 || marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      if (marker === 0x00 || marker === 0xd8) {
        throw new ResearchImageContractError("invalid_content", "JPEG marker 次序无效");
      }
      continue;
    }
    if (offset + 2 > bytes.length) throw new ResearchImageContractError("truncated_content", "JPEG segment 长度被截断");
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) {
      throw new ResearchImageContractError("truncated_content", "JPEG segment 长度越界");
    }
    const payload = bytes.subarray(offset + 2, offset + length);
    if (JPEG_SOF_MARKERS.has(marker)) {
      if (width || payload.length < 6) {
        throw new ResearchImageContractError("invalid_content", "JPEG SOF 无效或重复");
      }
      height = payload.readUInt16BE(1);
      width = payload.readUInt16BE(3);
    } else if (marker === 0xe1) {
      metadataKinds.add("container_metadata");
      const isExif = payload.length >= 6 && payload.subarray(0, 6).toString("latin1") === "Exif\0\0";
      if (isExif) {
        if (exifSeen) throw new ResearchImageContractError("invalid_content", "JPEG 包含多个 EXIF 容器");
        metadataKinds.add("exif");
        orientation = parseExifOrientation(payload);
        exifSeen = true;
      } else {
        metadataKinds.add("text_metadata");
      }
    } else if (marker === 0xe2) {
      metadataKinds.add("container_metadata");
      metadataKinds.add("icc_profile");
    } else if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) {
      metadataKinds.add(marker === 0xfe ? "text_metadata" : "container_metadata");
    }
    offset += length;
  }
  if (!width || !height || !sawSos) throw new ResearchImageContractError("invalid_content", "JPEG 缺少可识别 SOF 或 SOS");
  return { format: "jpeg", mimeType: "image/jpeg", width, height, orientation, metadataKinds };
}

function parseWebp(bytes: Buffer): ParsedImageHeader {
  if (bytes.length < 20 || bytes.subarray(0, 4).toString("ascii") !== "RIFF"
    || bytes.subarray(8, 12).toString("ascii") !== "WEBP") {
    throw new ResearchImageContractError("invalid_content", "WebP RIFF/WEBP magic bytes 无效");
  }
  if (bytes.readUInt32LE(4) !== bytes.length - 8) {
    throw new ResearchImageContractError("invalid_content", "WebP RIFF 长度无效或存在尾随载荷");
  }
  let offset = 12;
  let width = 0;
  let height = 0;
  let canvasWidth = 0;
  let canvasHeight = 0;
  let imageChunks = 0;
  let vp8xFlags = 0;
  const metadataKinds = new Set<ResearchImageUploadPreflight["metadataKinds"][number]>();
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) throw new ResearchImageContractError("truncated_content", "WebP chunk header 被截断");
    const type = bytes.subarray(offset, offset + 4).toString("ascii");
    const length = bytes.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;
    const payloadEnd = payloadStart + length;
    const end = payloadEnd + (length % 2);
    if (!Number.isSafeInteger(end) || end > bytes.length) {
      throw new ResearchImageContractError("truncated_content", "WebP chunk 长度越界");
    }
    const payload = bytes.subarray(payloadStart, payloadEnd);
    if (type === "VP8X") {
      if (canvasWidth || payload.length !== 10) throw new ResearchImageContractError("invalid_content", "WebP VP8X 无效或重复");
      vp8xFlags = payload[0]!;
      if ((vp8xFlags & 0xc1) !== 0) throw new ResearchImageContractError("invalid_content", "WebP VP8X 保留标志位必须为零");
      if ((vp8xFlags & 0x02) !== 0) throw new ResearchImageContractError("unsupported_animation", "首个图片附件切片不接受 WebP 动画");
      canvasWidth = readUInt24LE(payload, 4) + 1;
      canvasHeight = readUInt24LE(payload, 7) + 1;
      if ((vp8xFlags & 0x20) !== 0) metadataKinds.add("icc_profile");
      if ((vp8xFlags & 0x08) !== 0) metadataKinds.add("exif");
      if ((vp8xFlags & 0x04) !== 0) metadataKinds.add("text_metadata");
    } else if (type === "VP8 ") {
      if (++imageChunks > 1 || payload.length < 10 || payload[3] !== 0x9d || payload[4] !== 0x01 || payload[5] !== 0x2a) {
        throw new ResearchImageContractError("invalid_content", "WebP VP8 frame header 无效或重复");
      }
      width = payload.readUInt16LE(6) & 0x3fff;
      height = payload.readUInt16LE(8) & 0x3fff;
    } else if (type === "VP8L") {
      if (++imageChunks > 1 || payload.length < 5 || payload[0] !== 0x2f) {
        throw new ResearchImageContractError("invalid_content", "WebP VP8L frame header 无效或重复");
      }
      const packed = payload.readUInt32LE(1);
      width = (packed & 0x3fff) + 1;
      height = ((packed >>> 14) & 0x3fff) + 1;
    } else if (type === "ANIM" || type === "ANMF") {
      throw new ResearchImageContractError("unsupported_animation", "首个图片附件切片不接受 WebP 动画");
    } else if (type === "EXIF") {
      metadataKinds.add("exif");
    } else if (type === "ICCP") {
      metadataKinds.add("icc_profile");
    } else if (type === "XMP ") {
      metadataKinds.add("text_metadata");
    }
    offset = end;
  }
  if (offset !== bytes.length || imageChunks !== 1 || !width || !height) {
    throw new ResearchImageContractError("invalid_content", "WebP 缺少单一静态图像 frame");
  }
  if (canvasWidth && (canvasWidth !== width || canvasHeight !== height)) {
    throw new ResearchImageContractError("invalid_content", "静态 WebP canvas 与 frame 尺寸不一致");
  }
  return { format: "webp", mimeType: "image/webp", width, height, orientation: 1, metadataKinds };
}

function parseImage(bytes: Buffer): ParsedImageHeader {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return parsePng(bytes);
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) return parseJpeg(bytes);
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF"
    && bytes.subarray(8, 12).toString("ascii") === "WEBP") return parseWebp(bytes);
  throw new ResearchImageContractError("invalid_content", "文件 magic bytes 不是受支持的 PNG/JPEG/WebP");
}

/**
 * Header/container preflight only. The returned raw upload remains blocked: it is not proof that
 * compressed pixels decode safely, and must not be used as a persistence or model-input receipt.
 */
export function preflightResearchImageUpload(input: {
  bytes: Buffer;
  originalFilename: string;
  declaredMimeType: string;
}): ResearchImageUploadPreflight {
  const filename = assertSafeFilename(input.originalFilename);
  const declaredMime = normalizedMime(input.declaredMimeType);
  if (!(RESEARCH_IMAGE_MIME_TYPES as readonly string[]).includes(declaredMime)) {
    throw new ResearchImageContractError("unsupported_mime", "只接受 PNG、JPEG 和 WebP 图片附件");
  }
  if (mimeFromFilename(filename) !== declaredMime) {
    throw new ResearchImageContractError("mime_mismatch", "图片扩展名与声明 MIME 不一致");
  }
  if (input.bytes.length === 0 || input.bytes.length > RESEARCH_IMAGE_MAX_BYTES) {
    throw new ResearchImageContractError("invalid_content", "图片为空或超过原始字节上限");
  }
  if (looksLikeActiveText(input.bytes)) {
    throw new ResearchImageContractError("invalid_content", "SVG、HTML、XML 或脚本内容不能作为图片附件");
  }
  const parsed = parseImage(input.bytes);
  if (parsed.mimeType !== declaredMime) {
    throw new ResearchImageContractError("mime_mismatch", "图片 magic bytes 与声明 MIME 不一致");
  }
  if (parsed.width > RESEARCH_IMAGE_MAX_WIDTH || parsed.height > RESEARCH_IMAGE_MAX_HEIGHT) {
    throw new ResearchImageContractError("dimension_limit", "图片宽高超过安全上限");
  }
  const pixelCount = parsed.width * parsed.height;
  if (!Number.isSafeInteger(pixelCount) || pixelCount > RESEARCH_IMAGE_MAX_PIXELS) {
    throw new ResearchImageContractError("pixel_limit", "图片像素总量超过安全上限");
  }
  const swapsAxes = parsed.orientation >= 5 && parsed.orientation <= 8;
  return {
    contractVersion: RESEARCH_IMAGE_CONTRACT_VERSION,
    sourceSha256: sha256(input.bytes),
    byteSize: input.bytes.length,
    mimeType: parsed.mimeType,
    detectedFormat: parsed.format,
    encodedWidth: parsed.width,
    encodedHeight: parsed.height,
    displayWidth: swapsAxes ? parsed.height : parsed.width,
    displayHeight: swapsAxes ? parsed.width : parsed.height,
    pixelCount,
    exifOrientation: parsed.orientation,
    metadataKinds: [...parsed.metadataKinds].sort(),
    validationScope: "container_structure_and_dimensions_only",
    sanitization: {
      required: true,
      policyVersion: RESEARCH_IMAGE_SANITIZATION_POLICY.version,
      state: "blocked_pending_isolated_decode_and_reencode",
      rawBytesMayBePersisted: false,
      rawBytesMayBeSentToModel: false
    }
  };
}

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const stableRefSchema = z.string().trim().min(1).max(255).regex(/^[A-Za-z0-9._:-]+$/);
const versionSchema = z.string().trim().min(1).max(255);

/** Server-owned receipt emitted only after isolated decode, orientation normalization and re-encode. */
export const researchImagePageReceiptSchema = z.object({
  attachmentRef: stableRefSchema,
  attachmentSha256: sha256Schema,
  sourceSha256: sha256Schema,
  pageIndex: z.number().int().min(0).max(100_000),
  width: z.number().int().positive().max(RESEARCH_IMAGE_MAX_WIDTH),
  height: z.number().int().positive().max(RESEARCH_IMAGE_MAX_HEIGHT),
  pixelCount: z.number().int().positive().max(RESEARCH_IMAGE_MAX_PIXELS),
  orientationNormalized: z.literal(true),
  metadataStripped: z.literal(true),
  staticImage: z.literal(true),
  sanitizerVersion: versionSchema,
  decoderVersion: versionSchema
}).strict().superRefine((value, context) => {
  if (value.width * value.height !== value.pixelCount) {
    context.addIssue({ code: "custom", message: "pixelCount 必须等于 width * height" });
  }
  if (value.sourceSha256 === value.attachmentSha256) {
    context.addIssue({ code: "custom", message: "隔离重编码后的对象必须具有独立内容摘要" });
  }
});

export type ResearchImagePageReceipt = z.infer<typeof researchImagePageReceiptSchema>;

const researchImageSanitizedOutputInputSchema = z.object({
  source: researchImageUploadPreflightSchema,
  sanitizedBytes: z.instanceof(Buffer),
  attachmentRef: stableRefSchema,
  pageIndex: z.number().int().min(0).max(100_000).default(0),
  sanitizerVersion: versionSchema,
  decoderVersion: versionSchema
}).strict();

/**
 * Verifies the byte output of a trusted, resource-limited sanitizer/decoder and mints the only
 * page receipt accepted by observation materialization. V1 deliberately normalizes every input
 * to one static PNG so downstream bbox coordinates have one orientation and one container policy.
 */
export function verifyResearchImageSanitizedOutput(input: unknown): ResearchImagePageReceipt {
  const parsed = researchImageSanitizedOutputInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new ResearchImageContractError("invalid_page", "图片清洗验证输入、版本或附件引用无效");
  }
  if (parsed.data.sanitizedBytes.length === 0 || parsed.data.sanitizedBytes.length > RESEARCH_IMAGE_MAX_BYTES) {
    throw new ResearchImageContractError("invalid_page", "清洗后 PNG 为空或超过字节上限");
  }
  let sanitized: ParsedImageHeader;
  try {
    sanitized = parseImage(parsed.data.sanitizedBytes);
  } catch (error) {
    if (error instanceof ResearchImageContractError) throw error;
    throw new ResearchImageContractError("invalid_page", "清洗后图片容器无法复检");
  }
  if (sanitized.format !== "png" || sanitized.mimeType !== "image/png") {
    throw new ResearchImageContractError("invalid_page", "清洗器 v1 只能输出静态 PNG");
  }
  if (sanitized.orientation !== 1) {
    throw new ResearchImageContractError("invalid_page", "清洗后 PNG 不得保留方向变换");
  }
  if (sanitized.metadataKinds.size > 0) {
    throw new ResearchImageContractError("metadata_not_stripped", "清洗后 PNG 仍包含 EXIF、文本或 ICC 元数据");
  }
  if (sanitized.width !== parsed.data.source.displayWidth || sanitized.height !== parsed.data.source.displayHeight) {
    throw new ResearchImageContractError("invalid_page", "清洗后 PNG 尺寸未匹配方向归一化显示尺寸");
  }
  const pixelCount = sanitized.width * sanitized.height;
  if (!Number.isSafeInteger(pixelCount) || pixelCount !== parsed.data.source.pixelCount
    || pixelCount > RESEARCH_IMAGE_MAX_PIXELS) {
    throw new ResearchImageContractError("invalid_page", "清洗后 PNG 像素数与原图不一致或超限");
  }
  const attachmentSha256 = sha256(parsed.data.sanitizedBytes);
  if (attachmentSha256 === parsed.data.source.sourceSha256) {
    throw new ResearchImageContractError("metadata_not_stripped", "清洗输出与原始上传摘要相同，不能证明独立重编码");
  }
  const receipt = researchImagePageReceiptSchema.safeParse({
    attachmentRef: parsed.data.attachmentRef,
    attachmentSha256,
    sourceSha256: parsed.data.source.sourceSha256,
    pageIndex: parsed.data.pageIndex,
    width: sanitized.width,
    height: sanitized.height,
    pixelCount,
    orientationNormalized: true,
    metadataStripped: true,
    staticImage: true,
    sanitizerVersion: parsed.data.sanitizerVersion,
    decoderVersion: parsed.data.decoderVersion
  });
  if (!receipt.success) throw new ResearchImageContractError("invalid_page", "无法生成可信图片页回执");
  return receipt.data;
}

export const researchImageObservationModelOutputSchema = z.object({
  observations: z.array(z.object({
    kind: z.enum(["ocr_text", "caption", "figure", "table", "diagram", "equation", "other"]),
    content: z.string().trim().min(1).max(20_000),
    confidence: z.number().min(0).max(1),
    bbox: z.object({
      x: z.number().int().min(0),
      y: z.number().int().min(0),
      width: z.number().int().positive(),
      height: z.number().int().positive()
    }).strict()
  }).strict()).min(1).max(500)
}).strict();

export type ResearchImageObservationModelOutput = z.infer<typeof researchImageObservationModelOutputSchema>;

const researchImageObservationRunSchema = z.object({
  modelAlias: versionSchema,
  modelVersion: versionSchema,
  promptVersion: versionSchema,
  observerVersion: versionSchema
}).strict();

export interface MaterializedResearchImageObservation {
  contractVersion: typeof RESEARCH_IMAGE_CONTRACT_VERSION;
  kind: ResearchImageObservationModelOutput["observations"][number]["kind"];
  content: string;
  contentHash: string;
  confidence: number;
  trust: "untrusted_model_observation";
  review: { required: boolean; state: "pending" | "not_required"; threshold: number };
  anchor: {
    attachmentRef: string;
    attachmentSha256: string;
    pageIndex: number;
    bbox: { x: number; y: number; width: number; height: number };
    coordinateSpace: "orientation_normalized_pixel";
    pageWidth: number;
    pageHeight: number;
    regionHash: string;
  };
  provenance: {
    modelAlias: string;
    modelVersion: string;
    promptVersion: string;
    observerVersion: string;
    sanitizerVersion: string;
    decoderVersion: string;
  };
  observationHash: string;
}

/**
 * Accepts only a trusted, server-owned sanitized page receipt. The model cannot supply attachment
 * identity, file hashes, page numbers, versions, review state, offsets or hashes.
 */
export function materializeResearchImageObservations(input: {
  page: unknown;
  run: unknown;
  modelOutput: unknown;
  reviewThreshold?: number;
}): MaterializedResearchImageObservation[] {
  const page = researchImagePageReceiptSchema.safeParse(input.page);
  if (!page.success) {
    throw new ResearchImageContractError("metadata_not_stripped", "图片页缺少可信解码、方向归一和元数据清洗回执");
  }
  const run = researchImageObservationRunSchema.safeParse(input.run);
  const output = researchImageObservationModelOutputSchema.safeParse(input.modelOutput);
  const threshold = input.reviewThreshold ?? 0.75;
  if (!run.success || !output.success || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new ResearchImageContractError("invalid_model_output", "图片观察输出或运行版本不符合严格契约");
  }
  return output.data.observations.map((observation) => {
    const right = observation.bbox.x + observation.bbox.width;
    const bottom = observation.bbox.y + observation.bbox.height;
    if (!Number.isSafeInteger(right) || !Number.isSafeInteger(bottom)
      || right > page.data.width || bottom > page.data.height) {
      throw new ResearchImageContractError("invalid_model_output", "图片观察 bbox 超出方向归一化页边界");
    }
    const anchorWithoutHash = {
      attachmentRef: page.data.attachmentRef,
      attachmentSha256: page.data.attachmentSha256,
      pageIndex: page.data.pageIndex,
      bbox: observation.bbox,
      coordinateSpace: "orientation_normalized_pixel" as const,
      pageWidth: page.data.width,
      pageHeight: page.data.height
    };
    const regionHash = sha256(stableJson({ contractVersion: RESEARCH_IMAGE_CONTRACT_VERSION, ...anchorWithoutHash }));
    const contentHash = sha256(observation.content);
    const required = observation.confidence < threshold;
    const materializedWithoutHash = {
      contractVersion: RESEARCH_IMAGE_CONTRACT_VERSION,
      kind: observation.kind,
      content: observation.content,
      contentHash,
      confidence: observation.confidence,
      trust: "untrusted_model_observation" as const,
      review: { required, state: required ? "pending" as const : "not_required" as const, threshold },
      anchor: { ...anchorWithoutHash, regionHash },
      provenance: {
        ...run.data,
        sanitizerVersion: page.data.sanitizerVersion,
        decoderVersion: page.data.decoderVersion
      }
    };
    const observationHash = sha256(stableJson(materializedWithoutHash));
    return { ...materializedWithoutHash, observationHash };
  }).sort((left, right) => left.anchor.pageIndex - right.anchor.pageIndex
    || left.anchor.bbox.y - right.anchor.bbox.y
    || left.anchor.bbox.x - right.anchor.bbox.x
    || left.observationHash.localeCompare(right.observationHash));
}
