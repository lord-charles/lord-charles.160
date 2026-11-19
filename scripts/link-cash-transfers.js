/**
 * One-off: link cash transfer records to their learner (learner.learnerId),
 * matching only when unique ID AND reference both point to exactly one
 * learner. With --sync, also copies learner details to the linked records
 * (same rules as services/learnerCtSync: identity for all years; reference,
 * school and location only for this year's unpaid records; never class).
 *
 *   node scripts/link-cash-transfers.js            # dry run: counts only
 *   node scripts/link-cash-transfers.js --apply    # link
 *   node scripts/link-cash-transfers.js --apply --sync
 */
require("dotenv").config();
const mongoose = require("mongoose");
const CashTransfer = require("../models/ct");
const { syncCashTransfersFromLearners } = require("../services/learnerCtSync");

const apply = process.argv.includes("--apply");
const sync = process.argv.includes("--sync");
const BATCH = 500;

(async () => {
  if (!process.env.MONGODB_URL) throw new Error("Set MONGODB_URL first");
  mongoose.set("strictQuery", true);
  await mongoose.connect(process.env.MONGODB_URL, { socketTimeoutMS: 0 });

  const totals = { unlinked: 0, linkable: 0, noLearner: 0, ambiguous: 0, linked: 0, synced: 0 };
  const cursor = CashTransfer.aggregate([
    { $match: { "learner.learnerId": { $exists: false } } },
    { $project: { uid: "$learner.learnerUniqueID", ref: "$learner.reference" } },
    {
      $lookup: {
        from: "schooldata2023",
        localField: "uid",
        foreignField: "learnerUniqueID",
        as: "L",
        pipeline: [{ $project: { reference: 1 } }],
      },
    },
    {
      $project: {
        matches: {
          $map: {
            input: { $filter: { input: "$L", cond: { $eq: ["$$this.reference", "$ref"] } } },
            in: "$$this._id",
          },
        },
      },
    },
  ])
    .allowDiskUse(true)
    .cursor({ batchSize: BATCH });

  let ops = [];
  const learnerIds = new Set();
  const flush = async () => {
    if (apply && ops.length) {
      const r = await CashTransfer.bulkWrite(ops, { ordered: false });
      totals.linked += r.modifiedCount;
    }
    ops = [];
  };

  for await (const doc of cursor) {
    totals.unlinked++;
    if (doc.matches.length === 1) {
      totals.linkable++;
      learnerIds.add(String(doc.matches[0]));
      ops.push({
        updateOne: {
          filter: { _id: doc._id, "learner.learnerId": { $exists: false } },
          update: { $set: { "learner.learnerId": doc.matches[0] } },
        },
      });
      if (ops.length >= BATCH) await flush();
    } else if (doc.matches.length === 0) totals.noLearner++;
    else totals.ambiguous++;
  }
  await flush();

  if (apply && sync) {
    const ids = [...learnerIds];
    for (let i = 0; i < ids.length; i += BATCH) {
      totals.synced += await syncCashTransfersFromLearners(ids.slice(i, i + BATCH));
    }
  }

  console.log(JSON.stringify(totals, null, 1));
  if (!apply) console.log("Dry run. Add --apply to link (and --sync to update details).");
  await mongoose.disconnect();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
