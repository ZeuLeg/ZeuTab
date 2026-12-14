import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const expectedIcons = {
  16: "icons/icon16.png",
  32: "icons/icon32.png",
  48: "icons/icon48.png",
  128: "icons/icon128.png",
};

function fail(message) {
  throw new Error(message);
}

function validatePng(file, expectedSize) {
  const data = readFileSync(file);

  if (data.length < 33 || !data.subarray(0, 8).equals(PNG_SIGNATURE)) {
    fail(`${file}: invalid PNG signature`);
  }

  let offset = 8;
  let width;
  let height;
  let sawIend = false;
  const idat = [];

  while (offset + 12 <= data.length) {
    const length = data.readUInt32BE(offset);
    const typeStart = offset + 4;
    const chunkStart = offset + 8;
    const chunkEnd = chunkStart + length;
    const nextOffset = chunkEnd + 4;

    if (nextOffset > data.length) {
      fail(`${file}: truncated PNG chunk`);
    }

    const type = data.toString("ascii", typeStart, typeStart + 4);
    const chunk = data.subarray(chunkStart, chunkEnd);

    if (type === "IHDR") {
      if (length !== 13) fail(`${file}: invalid IHDR chunk`);
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
    } else if (type === "IDAT") {
      idat.push(chunk);
    } else if (type === "IEND") {
      sawIend = true;
      offset = nextOffset;
      break;
    }

    offset = nextOffset;
  }

  if (width !== expectedSize || height !== expectedSize) {
    fail(`${file}: expected ${expectedSize}x${expectedSize}, got ${width}x${height}`);
  }
  if (idat.length === 0) fail(`${file}: missing IDAT data`);
  if (!sawIend) fail(`${file}: missing IEND chunk`);
  if (offset !== data.length) fail(`${file}: unexpected trailing data`);

  try {
    inflateSync(Buffer.concat(idat));
  } catch (error) {
    fail(`${file}: corrupt image data (${error.message})`);
  }
}

const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));

for (const [size, file] of Object.entries(expectedIcons)) {
  if (manifest.icons?.[size] !== file) {
    fail(`manifest.json: expected icons.${size} to be ${file}`);
  }
  validatePng(file, Number(size));
}

console.log("Extension icons are valid PNG files with the expected dimensions.");
