/**
 * `node main.js <work>`: one review, run as a detached job so that nothing of it runs on the daemon's event loop. It reads
 * `<work>/request.json`, resumes or runs the review, and leaves the outcome in `<work>/main/outcome.json`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { ReviewRequest } from "./index.ts";
import { writeAtomically } from "./jobs.ts";
import { runReview } from "./run.ts";

const work = process.argv[2]!;
const request = JSON.parse(readFileSync(join(work, "request.json"), "utf8")) as ReviewRequest;
const outcome = await runReview(request, work);
writeAtomically(join(work, "main", "outcome.json"), JSON.stringify(outcome));
