import fs from "node:fs";
import path from "node:path";
import { resolveTimezone } from "./env.js";
import { extractCalendarEvents } from "./extract.js";
import { buildCompiledCalendar } from "./handler.js";
import {
  extractPriorRefs,
  formatRefFooter,
  toModelImage,
  type DownloadedImage,
  type HistoryTurn,
} from "./photon.js";

const MEDIA_TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".heic": "image/heic",
  ".heif": "image/heif",
};

async function readImage(filePath: string): Promise<DownloadedImage> {
  const ext = path.extname(filePath).toLowerCase();
  const image = await toModelImage(new Uint8Array(fs.readFileSync(filePath)), MEDIA_TYPES[ext] ?? "");
  if (!image) {
    throw new Error(`Unsupported image extension "${ext}". Use ${Object.keys(MEDIA_TYPES).join(", ")}.`);
  }
  return { ...image, filename: path.basename(filePath) };
}

function parseArgs(argv: string[]): {
  images: string[];
  text: string;
  followup?: string;
  timezone?: string;
  outDir: string;
} {
  const images: string[] = [];
  const textParts: string[] = [];
  let followup: string | undefined;
  let timezone: string | undefined;
  let outDir = process.cwd();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if ((arg === "--image" || arg === "-i") && argv[i + 1]) {
      images.push(argv[++i]!);
    } else if ((arg === "--text" || arg === "-t") && argv[i + 1]) {
      textParts.push(argv[++i]!);
    } else if ((arg === "--followup" || arg === "-f") && argv[i + 1]) {
      followup = argv[++i]!;
    } else if ((arg === "--tz" || arg === "--timezone") && argv[i + 1]) {
      timezone = argv[++i]!;
    } else if ((arg === "--out" || arg === "-o") && argv[i + 1]) {
      outDir = argv[++i]!;
    } else if (!arg.startsWith("-")) {
      if (fs.existsSync(arg) && fs.statSync(arg).isFile()) {
        images.push(arg);
      } else {
        textParts.push(arg);
      }
    }
  }

  return { images, text: textParts.join(" ").trim(), followup, timezone, outDir };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.text && args.images.length === 0) {
    console.log("Usage:");
    console.log('  npm run try -- --text "Coffee with Felix tomorrow 3pm at Blue Bottle"');
    console.log("  npm run try -- --image ./flyer.jpg --tz Asia/Shanghai");
    console.log('  npm run try -- --image ./ticket.png --followup "Move it to Friday 4pm"');
    process.exit(1);
  }

  const downloadedImages = await Promise.all(args.images.map(readImage));

  const tz = resolveTimezone(args.timezone);
  const now = new Date();
  console.log(`Timezone: ${tz} | Images: ${downloadedImages.length} | Text: ${args.text || "(none)"}`);

  const extraction = await extractCalendarEvents({
    text: args.text,
    images: downloadedImages,
    history: [],
    priorRefs: [],
    now,
    defaultTimezone: tz,
  });

  console.log("\n=== Extraction ===");
  console.log(JSON.stringify(extraction, null, 2));

  const calendar = buildCompiledCalendar(extraction, [], now, tz);
  console.log("\n=== Reply ===");
  const assistantText = calendar
    ? `${extraction.reply}\n\n${formatRefFooter(calendar.events)}`
    : extraction.reply;
  console.log(assistantText);

  if (calendar) {
    fs.mkdirSync(args.outDir, { recursive: true });
    const outPath = path.join(args.outDir, calendar.filename);
    fs.writeFileSync(outPath, calendar.ics, "utf8");
    console.log(`\n=== ICS Written: ${outPath} ===`);
    console.log(calendar.ics);
  }

  if (args.followup) {
    console.log(`\n--- Running follow-up: "${args.followup}" ---`);
    const history: HistoryTurn[] = [
      { role: "user", text: args.text || "[sent image]" },
      { role: "assistant", text: assistantText },
    ];
    const priorRefs = extractPriorRefs(history);
    const followExtraction = await extractCalendarEvents({
      text: args.followup,
      images: [],
      history,
      priorRefs,
      now,
      defaultTimezone: tz,
    });
    console.log("\n=== Follow-up Extraction ===");
    console.log(JSON.stringify(followExtraction, null, 2));
    const followCalendar = buildCompiledCalendar(followExtraction, priorRefs, now, tz);
    if (followCalendar) {
      const outPath = path.join(args.outDir, `updated-${followCalendar.filename}`);
      fs.writeFileSync(outPath, followCalendar.ics, "utf8");
      console.log(`\n=== Updated ICS Written: ${outPath} ===`);
      console.log(followCalendar.ics);
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
