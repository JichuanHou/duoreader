import fs from "node:fs";
import path from "node:path";

const [iconsetDir, outputFile] = process.argv.slice(2);

if (!iconsetDir || !outputFile) {
  console.error("Usage: node tools/build_icns.mjs <iconset-dir> <output-icns>");
  process.exit(1);
}

const entries = [
  ["icon_16x16.png", "icp4"],
  ["icon_16x16@2x.png", "icp5"],
  ["icon_32x32@2x.png", "icp6"],
  ["icon_128x128.png", "ic07"],
  ["icon_128x128@2x.png", "ic08"],
  ["icon_256x256@2x.png", "ic09"],
  ["icon_512x512@2x.png", "ic10"],
];

const chunks = [];

for (const [fileName, type] of entries) {
  const filePath = path.join(iconsetDir, fileName);
  if (!fs.existsSync(filePath)) {
    continue;
  }
  const png = fs.readFileSync(filePath);
  const length = 8 + png.length;
  const header = Buffer.alloc(8);
  header.write(type, 0, 4, "ascii");
  header.writeUInt32BE(length, 4);
  chunks.push(header, png);
}

if (!chunks.length) {
  console.error("No icon PNGs found.");
  process.exit(1);
}

const totalLength = 8 + chunks.reduce((sum, chunk) => sum + chunk.length, 0);
const fileHeader = Buffer.alloc(8);
fileHeader.write("icns", 0, 4, "ascii");
fileHeader.writeUInt32BE(totalLength, 4);

fs.mkdirSync(path.dirname(outputFile), { recursive: true });
fs.writeFileSync(outputFile, Buffer.concat([fileHeader, ...chunks], totalLength));
