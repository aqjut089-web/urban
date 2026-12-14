const fs = require("fs");
const path = require("path");

const publicDir = path.join(__dirname, "..", "public");
fs.mkdirSync(publicDir, { recursive: true });
fs.copyFileSync(
  path.join(__dirname, "..", "urban_tuxedo.html"),
  path.join(publicDir, "index.html")
);
