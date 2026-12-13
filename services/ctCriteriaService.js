const CTCriteria = require("../models/CTCriteria");
const School = require("../models/school-data");

/**
 * Only learners in open schools qualify for cash transfers. A school counts
 * as open when schoolStatus.isOpen is "Open", "Yes", or "Fully Functional". Historical eligibility also
 * considers the recorded closure date.
 */
const OPEN_STATUS = /^\s*(open|yes|fully functional)\s*$/i;
const CLOSED_STATUS = /^\s*(closed|no)\s*$/i;
const isOpenStatus = (status) => OPEN_STATUS.test(String(status || "").trim());

const OPEN_CODES_TTL_MS = 10 * 60 * 1000;
let openCodesCache = { at: 0, codes: null, pending: null };

/** Codes of open schools, cached in memory for 10 minutes. */
const openSchoolCodes = async () => {
  if (openCodesCache.codes && Date.now() - openCodesCache.at < OPEN_CODES_TTL_MS) {
    return openCodesCache.codes;
  }
  if (!openCodesCache.pending) {
    openCodesCache.pending = School.distinct("code", {
      "schoolStatus.isOpen": OPEN_STATUS,
    })
      .then((codes) => {
        openCodesCache = { at: Date.now(), codes, pending: null };
        return codes;
      })
      .catch((err) => {
        openCodesCache.pending = null;
        throw err;
      });
  }
  return openCodesCache.pending;
};

/** Year from ?year= / body.year, defaulting to the current year. */
const resolveYear = (req) =>
  parseInt(req?.query?.year ?? req?.body?.year, 10) || new Date().getFullYear();

const activeCriteria = (year, extra = {}) =>
  CTCriteria.find({ isActive: true, academicYear: year, ...extra }).lean();

const hasTargeting = (t) =>
  !!t &&
  ["ownership", "states", "counties", "payams"].some((k) => t[k]?.length);

/**
 * Learner-level filter for a criteria's targeting (fields on 2023Data).
 * Ownership lives on the school, so it becomes a list of school codes.
 */
const targetingFilter = async (t, open, codeCache) => {
  if (!hasTargeting(t)) return { code: { $in: open } };
  const filter = { code: { $in: open } };
  if (t.states?.length) filter.state10 = { $in: t.states };
  if (t.counties?.length) filter.county28 = { $in: t.counties };
  if (t.payams?.length) filter.payam28 = { $in: t.payams };
  if (t.ownership?.length) {
    const key = [...t.ownership].sort().join("|");
    if (!codeCache.has(key)) {
      codeCache.set(
        key,
        await School.distinct("code", { schoolOwnerShip: { $in: t.ownership } })
      );
    }
    const openSet = new Set(open);
    filter.code = { $in: codeCache.get(key).filter((c) => openSet.has(c)) };
  }
  return filter;
};

/**
 * $or conditions selecting learners eligible under any of `criteria`:
 * education type + class, the disability rule per gender, and targeting.
 */
const eligibilityConditions = async (criteria, year) => {
  if (!criteria.length) return [];
  // A dated closure supports earlier years. The closure year itself is
  // excluded because there is no eligibility date within that year.
  const open = year < new Date().getFullYear()
    ? await School.distinct("code", {
        $or: [
          { "schoolStatus.isOpen": OPEN_STATUS },
          {
            "schoolStatus.isOpen": CLOSED_STATUS,
            "schoolStatus.closedDate": { $gte: new Date(Date.UTC(year + 1, 0, 1)) },
          },
        ],
      })
    : await openSchoolCodes();
  const codeCache = new Map();
  const conditions = [];
  for (const c of criteria) {
    const where = await targetingFilter(c.targeting, open, codeCache);
    for (const cls of c.classes || []) {
      for (const [gender, key] of [["M", "male"], ["F", "female"]]) {
        conditions.push({
          education: c.educationType,
          class: cls.className,
          gender,
          ...(cls.requiresDisability?.[key] ? { isWithDisability: true } : {}),
          ...where,
        });
      }
    }
  }
  return conditions;
};

/** True when a learner/school falls inside the criteria's targeting. */
const matchesTargeting = (c, { state10, county28, payam28, ownership }) => {
  const t = c.targeting;
  if (!hasTargeting(t)) return true;
  const ok = (list, value) => !list?.length || list.includes(value);
  return (
    ok(t.states, state10) &&
    ok(t.counties, county28) &&
    ok(t.payams, payam28) &&
    ok(t.ownership, ownership)
  );
};

const targetingFields = ["ownership", "states", "counties", "payams"];

const prioritizeAmountCriteria = (criteria) => [...criteria].sort((a, b) => {
  const specificity = (rule) =>
    targetingFields.filter((key) => rule.targeting?.[key]?.length).length;
  return specificity(b) - specificity(a) || String(a._id).localeCompare(String(b._id));
});

/** A class's amount for this learner: the disability amount when set. */
const amountFor = (cls, hasDisability) =>
  hasDisability && cls?.amountWithDisability != null
    ? cls.amountWithDisability
    : cls?.amount;

const resolveApprovedAmount = (criteria, {
  year, tranche, education, className, gender, hasDisability, location,
}) => {
  const genderKey = { M: "male", F: "female" }[gender];
  if (genderKey !== "male" && genderKey !== "female") return null;

  for (const rule of criteria) {
    if (rule.academicYear !== year || rule.tranche !== tranche ||
        rule.educationType !== education || !matchesTargeting(rule, location)) {
      continue;
    }
    const cls = rule.classes?.find((entry) => entry.className === className);
    if (cls && (!cls.requiresDisability?.[genderKey] || hasDisability)) {
      return {
        amount: amountFor(cls, hasDisability),
        currency: rule.currency,
        // The class's disability amount was used (not the standard one)
        withDisabilityRate: !!hasDisability && cls.amountWithDisability != null,
      };
    }
  }
  return null;
};

module.exports = {
  isOpenStatus,
  openSchoolCodes,
  resolveYear,
  activeCriteria,
  eligibilityConditions,
  matchesTargeting,
  prioritizeAmountCriteria,
  resolveApprovedAmount,
  amountFor,
};
