import { fileURLToPath } from "node:url";
import { mkdir, writeFile } from "node:fs/promises";
import sharp from "sharp";
import { brandMark, communityMark, palettes } from "../packages/contracts/src/theme.ts";

interface MarkSource {
  readonly path: string;
  readonly fillRule?: string;
  readonly bounds: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly opticalOffset?: { readonly x: number; readonly y: number };
}

const web = new URL("../apps/web/public/", import.meta.url);
const community = new URL("../apps/community/public/", import.meta.url);
const mobile = new URL("../apps/mobile/assets/", import.meta.url);
const color = palettes.light;

const anvilSource: MarkSource = {
  ...brandMark,
  // Optical correction balances the heavy heel against the tapered horn.
  opticalOffset: { x: 0.0225, y: 0.015 },
};
const communitySource: MarkSource = {
  ...communityMark,
  // Slight upward shift keeps the speech bubble body optically centered above the tail.
  opticalOffset: { x: 0, y: 0.008 },
};

const pathMarkup = (source: MarkSource) =>
  `<path d="${source.path}" fill="currentColor"${source.fillRule ? ` fill-rule="${source.fillRule}"` : ""}/>`;

const mark = (ink: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${brandMark.viewBox}" color="${ink}">${pathMarkup(anvilSource)}</svg>\n`;

function artwork(
  source: MarkSource,
  canvas: { width: number; height: number },
  markWidth: number,
  ink: string,
  background?: string,
  radius?: number,
) {
  const { x, y, width, height } = source.bounds;
  const center = { x: x + (width - 1) / 2, y: y + (height - 1) / 2 };
  const scale = markWidth / width;
  const tx = canvas.width / 2 - center.x * scale + markWidth * (source.opticalOffset?.x ?? 0);
  const ty = canvas.height / 2 - center.y * scale + markWidth * (source.opticalOffset?.y ?? 0);
  const bgRect = background
    ? `<rect width="100%" height="100%"${radius ? ` rx="${radius}"` : ""} fill="${background}"/>`
    : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${canvas.width} ${canvas.height}">${bgRect}<g color="${ink}" transform="translate(${tx.toFixed(4)} ${ty.toFixed(4)}) scale(${scale.toFixed(6)})">${pathMarkup(source)}</g></svg>\n`;
}

async function png(svg: string, destination: URL, size: number, opaque = false) {
  const image = sharp(Buffer.from(svg)).resize(size);
  await (opaque ? image.removeAlpha() : image).png().toFile(fileURLToPath(destination));
}

// ICO supports PNG entries; keep browser fallbacks derived from the same SVG artwork.
async function writeIco(svg: string, destination: URL) {
  const sizes = [16, 32, 48];
  const entries = await Promise.all(
    sizes.map((size) => sharp(Buffer.from(svg)).resize(size).png().toBuffer()),
  );
  const header = Buffer.alloc(6 + entries.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);
  let offset = header.length;
  for (const [index, entry] of entries.entries()) {
    const at = 6 + index * 16;
    header[at] = sizes[index] ?? 0;
    header[at + 1] = sizes[index] ?? 0;
    header.writeUInt16LE(1, at + 4);
    header.writeUInt16LE(32, at + 6);
    header.writeUInt32LE(entry.length, at + 8);
    header.writeUInt32LE(offset, at + 12);
    offset += entry.length;
  }
  await writeFile(destination, Buffer.concat([header, ...entries]));
}

await Promise.all([
  mkdir(new URL("brand/", web), { recursive: true }),
  mkdir(community, { recursive: true }),
  mkdir(mobile, { recursive: true }),
]);

const square = { width: 1024, height: 1024 };
const icon = artwork(anvilSource, square, 800, palettes.dark.foreground, color.accent);
const maskable = artwork(anvilSource, square, 600, palettes.dark.foreground, color.accent);
const favicon = artwork(
  anvilSource,
  { width: 32, height: 32 },
  28,
  palettes.dark.foreground,
  color.accent,
);

const communityIcon = artwork(
  communitySource,
  square,
  704,
  palettes.dark.foreground,
  communityMark.accent,
);
const communityFavicon = artwork(
  communitySource,
  { width: 32, height: 32 },
  23.5,
  palettes.dark.foreground,
  communityMark.accent,
  7,
);

await Promise.all([
  writeFile(new URL("icon.svg", web), icon),
  writeFile(new URL("favicon.svg", web), favicon),
  writeFile(new URL("brand/mark.svg", web), mark("currentColor")),
  writeFile(new URL("brand/mark-blue.svg", web), mark(color.accent)),
  writeFile(new URL("brand/mark-white.svg", web), mark(palettes.dark.foreground)),
  png(icon, new URL("icon.png", mobile), 1024, true),
  png(icon, new URL("apple-touch-icon.png", web), 180, true),
  png(icon, new URL("brand/icon-192.png", web), 192, true),
  png(icon, new URL("brand/icon-512.png", web), 512, true),
  png(maskable, new URL("brand/maskable-512.png", web), 512, true),
  png(artwork(anvilSource, square, 600, "#ffffff"), new URL("adaptive-icon.png", mobile), 1024),
  png(artwork(anvilSource, square, 600, "#ffffff"), new URL("notification-icon.png", mobile), 96),
  png(artwork(anvilSource, square, 800, color.accent), new URL("splash-light.png", mobile), 1024),
  png(
    artwork(anvilSource, square, 800, palettes.dark.accent),
    new URL("splash-dark.png", mobile),
    1024,
  ),
  png(
    artwork(anvilSource, { width: 1200, height: 630 }, 700, palettes.dark.foreground, color.accent),
    new URL("brand/social.png", web),
    1200,
    true,
  ),
  writeFile(
    new URL("site.webmanifest", web),
    JSON.stringify(
      {
        name: "Kanvil",
        short_name: "Kanvil",
        start_url: "/",
        scope: "/",
        display: "standalone",
        background_color: color.background,
        theme_color: color.accent,
        icons: [
          { src: "/brand/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "/brand/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
          {
            src: "/brand/maskable-512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
      null,
      2,
    ) + "\n",
  ),
  writeIco(favicon, new URL("favicon.ico", web)),
  writeFile(new URL("favicon.svg", community), communityFavicon),
  png(communityIcon, new URL("apple-touch-icon.png", community), 180, true),
  writeIco(communityFavicon, new URL("favicon.ico", community)),
]);
