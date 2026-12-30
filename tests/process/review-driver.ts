/** `node review-driver.ts <request.json>`: one daemon's call of `review`, killed by tests at any point; the outcome goes to `<request.json>.outcome`. */
import { readFileSync, writeFileSync } from "node:fs";

import { review } from "../../src/flow/review/index.ts";

const path = process.argv[2]!;
const outcome = await review(JSON.parse(readFileSync(path, "utf8")));
writeFileSync(`${path}.outcome`, JSON.stringify(outcome));
