/**
 * Keeps cash transfer records (cashtransfers) and learner records
 * (schooldata2023) in step. The learner record is the master for who the
 * learner is; the cash transfer record is the master for its validation and
 * payment.
 *
 *   schooldata2023            cashtransfers
 *   firstName/middle/last  -> learner.name.*            all years
 *   dob, gender            -> learner.dob, .gender      all years
 *   learnerUniqueID        -> learner.learnerUniqueID   all years
 *   disabilities           -> learner.disabilities      all years
 *   reference              -> learner.reference         this year, not paid
 *   school, code, education-> school.name/code/type     this year, not paid
 *   state10/county28/payam -> location.*                this year, not paid
 *   class                     not synced: the amount was approved for the
 *                             class at validation
 *
 *   isCTValidated[year]    <- validation.isValidated / invalidationReason /
 *                             finalSerialCtefNumber
 *   isDisbursed[year]      <- amounts.approved.isDisbursed
 */
const mongoose = require("mongoose");
const SchoolData = require("../models/2023Data");
const CashTransfer = require("../models/ct");

const LEARNER_FIELDS =
  "firstName middleName lastName dob gender learnerUniqueID reference disabilities school code education state10 county28 payam28";

/** Cash transfer records of a learner: linked by id, or (older records)
 * by both unique ID and reference. */
const recordsOf = (learner) => {
  const or = [{ "learner.learnerId": learner._id }];
  if (learner.learnerUniqueID && learner.reference) {
    or.push({
      "learner.learnerId": { $exists: false },
      "learner.learnerUniqueID": learner.learnerUniqueID,
      "learner.reference": learner.reference,
    });
  }
  return { $or: or };
};

/**
 * Copies learner changes to their cash transfer records.
 * @returns number of cash transfer records changed
 */
async function syncCashTransfersFromLearners(learnerIds) {
  const ids = [...new Set((learnerIds || []).map(String))].filter((id) =>
    mongoose.Types.ObjectId.isValid(id)
  );
  if (!ids.length) return 0;
  const learners = await SchoolData.find({ _id: { $in: ids } }).select(LEARNER_FIELDS).lean();
  const year = new Date().getFullYear();
  const ops = [];

  for (const l of learners) {
    const identity = {
      "learner.learnerId": l._id,
      "learner.name.firstName": l.firstName,
      "learner.name.middleName": l.middleName,
      "learner.name.lastName": l.lastName,
      "learner.dob": l.dob != null ? String(l.dob) : l.dob,
      "learner.gender": l.gender,
      "learner.learnerUniqueID": l.learnerUniqueID,
      "learner.disabilities": l.disabilities,
    };
    // Drop unknown values rather than blanking the cash transfer record
    Object.keys(identity).forEach((k) => identity[k] === undefined && delete identity[k]);

    ops.push({ updateMany: { filter: recordsOf(l), update: { $set: identity } } });
    ops.push({
      updateMany: {
        filter: {
          $and: [
            recordsOf(l),
            { year, "amounts.approved.isDisbursed": { $ne: true } },
          ],
        },
        update: {
          $set: {
            "learner.reference": l.reference,
            "school.name": l.school,
            "school.code": l.code,
            "school.type": l.education,
            "location.state10": l.state10,
            "location.county28": l.county28,
            "location.payam28": l.payam28,
          },
        },
      },
    });
  }
  if (!ops.length) return 0;
  const res = await CashTransfer.bulkWrite(ops, { ordered: false });
  return res.modifiedCount;
}

/** Sets the learner's entry for `year` in a yearly list (isCTValidated...). */
const upsertYearEntry = (list, year, values) => {
  const entries = Array.isArray(list) ? list.filter((e) => e && e.year != null) : [];
  const i = entries.findIndex((e) => e.year === year);
  if (i >= 0) entries[i] = { ...entries[i], ...values, year };
  else entries.push({ ...values, year });
  return entries;
};

/**
 * Copies a cash transfer record's identity edits, validation and payment to
 * its learner. Pass the record as saved.
 */
async function syncLearnerFromCashTransfer(ct, changedPaths = []) {
  if (!ct) return false;
  const learnerId = ct.learner?.learnerId;
  const learner = learnerId
    ? await SchoolData.findById(learnerId)
    : ct.learner?.learnerUniqueID && ct.learner?.reference
    ? await SchoolData.findOne({
        learnerUniqueID: ct.learner.learnerUniqueID,
        reference: ct.learner.reference,
      })
    : null;
  if (!learner) return false;

  const changed = (prefix) => changedPaths.some((p) => p === prefix || p.startsWith(`${prefix}.`));
  const set = {};
  if (changed("learner.name")) {
    if (ct.learner.name?.firstName !== undefined) set.firstName = ct.learner.name.firstName;
    if (ct.learner.name?.middleName !== undefined) set.middleName = ct.learner.name.middleName;
    if (ct.learner.name?.lastName !== undefined) set.lastName = ct.learner.name.lastName;
  }
  if (changed("learner.dob") && ct.learner.dob) set.dob = ct.learner.dob;
  if (changed("learner.gender") && ct.learner.gender) set.gender = ct.learner.gender;
  if (changed("learner.disabilities") && ct.learner.disabilities) {
    set.disabilities = ct.learner.disabilities;
  }
  if (changed("validation")) {
    set.isCTValidated = upsertYearEntry(learner.toObject().isCTValidated, ct.year, {
      validated: !!ct.validation?.isValidated,
      invalidationReason: ct.validation?.invalidationReason || "",
      ...(ct.validation?.finalSerialCtefNumber != null
        ? { CTEFSerialNumber: String(ct.validation.finalSerialCtefNumber) }
        : {}),
    });
  }
  if (changed("amounts")) {
    set.isDisbursed = upsertYearEntry(learner.toObject().isDisbursed, ct.year, {
      disbursed: !!ct.amounts?.approved?.isDisbursed,
    });
  }
  if (!Object.keys(set).length) return false;
  await SchoolData.updateOne({ _id: learner._id }, { $set: set });

  // Link the record for next time
  if (!learnerId) {
    await CashTransfer.updateOne({ _id: ct._id }, { $set: { "learner.learnerId": learner._id } });
  }
  return true;
}

/** Dotted paths present in a (possibly nested) update body. */
const pathsOf = (obj, prefix = "") =>
  Object.entries(obj || {}).flatMap(([k, v]) =>
    v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date)
      ? [`${prefix}${k}`, ...pathsOf(v, `${prefix}${k}.`)]
      : [`${prefix}${k}`]
  );

/**
 * Nested update body -> dotted $set, so `{ validation: { isValidated } }`
 * changes only that field instead of replacing the whole sub-document.
 * Arrays (e.g. disabilities, paymentWitnesses) are set as a whole.
 */
const toDottedSet = (obj, prefix = "", out = {}) => {
  Object.entries(obj || {}).forEach(([k, v]) => {
    if (k.startsWith("$")) return; // no operators from request bodies
    const key = `${prefix}${k}`;
    if (v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date)) {
      toDottedSet(v, `${key}.`, out);
    } else {
      out[key] = v;
    }
  });
  return out;
};

module.exports = {
  toDottedSet,
  syncCashTransfersFromLearners,
  syncLearnerFromCashTransfer,
  pathsOf,
  recordsOf,
};
