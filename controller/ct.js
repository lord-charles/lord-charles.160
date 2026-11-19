const CashTransfer = require("../models/ct");
const CTCriteria = require("../models/CTCriteria");
const { matchesTargeting, isOpenStatus } = require("../services/ctCriteriaService");
const {
  syncLearnerFromCashTransfer,
  pathsOf,
  recordsOf,
  toDottedSet,
} = require("../services/learnerCtSync");
const mongoose = require("mongoose");
const SchoolData = require("../models/2023Data");
const School = require("../models/school-data");

// Helper function to intelligently parse numbers from strings
const parseNumberFromString = (value) => {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  // Convert to string first
  const stringValue = String(value);

  // Remove all non-digit characters except decimal point and minus sign
  const cleanedValue = stringValue.replace(/[^\d.-]/g, "");

  // If empty after cleaning, return null
  if (!cleanedValue) {
    return null;
  }

  // Parse as number
  const parsedNumber = parseFloat(cleanedValue);

  // Return null if not a valid number
  return isNaN(parsedNumber) ? null : Math.floor(Math.abs(parsedNumber));
};

// Create a new cash transfer
exports.createCashTransfer = async (req, res) => {
  try {
    const {
      learnerId,
      isValidated,
      CTEFSerialNumber,
      ctAttendance,
      invalidationReason,
      tranche,
    } = req.body;

    const learner = await SchoolData.findById(learnerId);
    if (!learner) {
      return res.status(404).json({ error: "Learner not found" });
    }

    // Get school ownership dynamically
    const schoolInfo = await School.findOne({ code: learner.code }).select(
      "schoolOwnerShip schoolStatus"
    );
    const schoolOwnership = schoolInfo?.schoolOwnerShip || "Public";

    // Cash transfers are only for learners in open schools
    if (!isOpenStatus(schoolInfo?.schoolStatus?.isOpen)) {
      return res.status(400).json({
        error: "This learner's school is not open, so it is not eligible for cash transfers",
      });
    }

    // Criteria for this year whose targeting covers the learner's school
    const candidates = await CTCriteria.find({
      tranche: tranche,
      educationType: learner.education,
      isActive: true,
      academicYear: new Date().getFullYear(),
    }).lean();
    const criteria = candidates.find((c) =>
      matchesTargeting(c, {
        state10: learner.state10,
        county28: learner.county28,
        payam28: learner.payam28,
        ownership: schoolOwnership,
      })
    );

    if (!criteria) {
      return res.status(400).json({
        error: "CT Criteria not found for this tranche and education type",
      });
    }

    const classCriterion = criteria.classes.find(
      (c) => c.className === learner.class
    );

    if (!classCriterion) {
      return res
        .status(400)
        .json({ error: "CT Criteria not found for this learner's class" });
    }

    const cashTransferData = {
      tranche: tranche,
      year: new Date().getFullYear(),
      location: {
        state10: learner.state10,
        county28: learner.county28,
        payam28: learner.payam28,
      },
      school: {
        name: learner.school,
        code: learner.code,
        type: learner.education,
        ownership: schoolOwnership,
      },
      learner: {
        learnerId: learner._id,
        dob: learner.dob.toString() || null,
        name: {
          firstName: learner.firstName,
          middleName: learner.middleName,
          lastName: learner.lastName,
        },
        learnerUniqueID: learner.learnerUniqueID,
        reference: learner.reference,
        classInfo: {
          class: learner.class,
          classStream: learner.formstream,
        },
        gender: learner.gender,
        attendance: ctAttendance,
        disabilities: learner.disabilities,
      },
      validation: {
        isValidated: isValidated,
        invalidationReason: invalidationReason || "",
        finalSerialCtefNumber: parseNumberFromString(
          CTEFSerialNumber[0].Number
        ),
        dateValidatedAtSchool: CTEFSerialNumber[0].DateIssued,
      },
      amounts: {
        approved: {
          amount: classCriterion.amount,
          currency: criteria.currency,
        },
      },
    };

    // This learner's record for the year: linked by id, or an older record
    // whose unique ID AND reference both match. (Matching on either one alone
    // overwrote other learners' records when unique IDs repeated.)
    const existingCashTransfer = await CashTransfer.findOne({
      $and: [{ year: cashTransferData.year }, recordsOf(learner)],
    });

    let cashTransfer;
    if (existingCashTransfer) {
      // Update the existing record
      cashTransfer = await CashTransfer.findOneAndUpdate(
        { _id: existingCashTransfer._id },
        cashTransferData,
        { new: true }
      );
    } else {
      // Create a new record
      cashTransfer = await CashTransfer.create(cashTransferData);
    }

    // Ensure only one isCTValidated entry per year
    const currentYear = new Date().getFullYear();
    learner.isCTValidated = learner.isCTValidated.filter(
      (entry) => entry.year !== currentYear
    );
    learner.isCTValidated.push({
      year: currentYear,
      validated: isValidated,
      invalidationReason: invalidationReason || "",
      CTEFSerialNumber: parseNumberFromString(CTEFSerialNumber[0].Number),
      dateInvalidated: new Date(),
      validatedBy: CTEFSerialNumber[0].validatedBy,
    });
    await learner.save();

    res.status(201).json(cashTransfer);
  } catch (error) {
    console.log(error);
    res.status(400).json({ error: error.message });
  }
};

// Get all cash transfers with optional filters
exports.getAllCashTransfers = async (req, res) => {
  try {
    const filters = req.query || {};
    const cashTransfers = await CashTransfer.find(filters);
    res.status(200).json(cashTransfers);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

// Get a single cash transfer by ID
exports.getCashTransferById = async (req, res) => {
  try {
    const cashTransfer = await CashTransfer.findById(req.params.id);
    if (!cashTransfer) {
      return res.status(404).json({ error: "Cash transfer not found" });
    }
    res.status(200).json(cashTransfer);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

// Update a cash transfer
exports.updateCashTransfer = async (req, res) => {
  try {
    // Only the fields sent change (a nested body used to replace whole
    // sections such as validation)
    const update = toDottedSet(req.body);
    delete update._id;
    const cashTransfer = await CashTransfer.findByIdAndUpdate(
      req.params.id,
      { $set: update },
      { new: true, runValidators: true }
    );
    if (!cashTransfer) {
      return res.status(404).json({ error: "Cash transfer not found" });
    }
    // Validation, payment and name edits also belong on the learner record
    await syncLearnerFromCashTransfer(cashTransfer, pathsOf(req.body)).catch((err) =>
      console.error("[ct] learner sync failed:", err.message)
    );
    res.status(200).json(cashTransfer);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

// Delete a cash transfer
exports.deleteCashTransfer = async (req, res) => {
  try {
    const cashTransfer = await CashTransfer.findByIdAndDelete(req.params.id);
    if (!cashTransfer) {
      return res.status(404).json({ error: "Cash transfer not found" });
    }
    res.status(200).json({ message: "Cash transfer deleted successfully" });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

exports.getStatCardData = async (req, res) => {
  try {
    const { tranche, state, county, payam, year } = req.query;

    // Build match conditions
    const matchConditions = {};
    if (state) matchConditions["location.state10"] = state;
    if (county) matchConditions["location.county10"] = county;
    if (payam) matchConditions["location.payam10"] = payam;
    if (year) matchConditions.year = parseInt(year);
    if (tranche) matchConditions.tranche = parseInt(tranche);

    // Get criteria data for amount calculation
    const criteriaData = await CTCriteria.find({
      tranche: parseInt(tranche || 1),
      isActive: true,
      academicYear: parseInt(year) || new Date().getFullYear(),
    });

    // Create amount lookup map
    const amountMap = {};
    criteriaData.forEach((criteria) => {
      criteria.classes.forEach((classInfo) => {
        amountMap[classInfo.className] = {
          amount: classInfo.amount,
          requiresDisability: classInfo.requiresDisability,
        };
      });
    });

    // Total disbursed: count disbursed learners per class/gender/disability in
    // the database (a few rows) instead of loading every record into Node
    const disbursedGroups = await CashTransfer.aggregate([
      { $match: { ...matchConditions, "amounts.approved.isDisbursed": true } },
      {
        $group: {
          _id: {
            class: "$learner.classInfo.class",
            gender: "$learner.gender",
            hasDisability: {
              $anyElementTrue: [
                {
                  $map: {
                    input: {
                      $objectToArray: {
                        $ifNull: [
                          { $arrayElemAt: ["$learner.disabilities.disabilities", 0] },
                          {},
                        ],
                      },
                    },
                    as: "d",
                    in: {
                      $and: [{ $isNumber: "$$d.v" }, { $gt: ["$$d.v", 1] }],
                    },
                  },
                },
              ],
            },
          },
          count: { $sum: 1 },
        },
      },
    ]);

    let totalAmountDisbursed = 0;
    disbursedGroups.forEach(({ _id, count }) => {
      const classData = amountMap[_id.class];
      if (!classData) return;
      // Same payment rule as before: girls unless the class requires a
      // disability for girls; boys only when required and they have one
      const qualifies =
        (_id.gender === "F" && !classData.requiresDisability.female) ||
        (_id.gender === "M" &&
          classData.requiresDisability.male &&
          _id.hasDisability);
      if (qualifies) totalAmountDisbursed += classData.amount * count;
    });

    // Simple aggregation pipeline for other stats
    const pipeline = [
      { $match: matchConditions },
      {
        $addFields: {
          disabilityInfo: {
            $ifNull: [{ $arrayElemAt: ["$learner.disabilities", 0] }, {}],
          },
        },
      },
      {
        $addFields: {
          hasDisability: {
            $cond: {
              if: { $ifNull: ["$disabilityInfo.disabilities", false] },
              then: {
                $or: [
                  {
                    $gt: [
                      {
                        $ifNull: [
                          "$disabilityInfo.disabilities.difficultySeeing",
                          1,
                        ],
                      },
                      1,
                    ],
                  },
                  {
                    $gt: [
                      {
                        $ifNull: [
                          "$disabilityInfo.disabilities.difficultyHearing",
                          1,
                        ],
                      },
                      1,
                    ],
                  },
                  {
                    $gt: [
                      {
                        $ifNull: [
                          "$disabilityInfo.disabilities.difficultyTalking",
                          1,
                        ],
                      },
                      1,
                    ],
                  },
                  {
                    $gt: [
                      {
                        $ifNull: [
                          "$disabilityInfo.disabilities.difficultySelfCare",
                          1,
                        ],
                      },
                      1,
                    ],
                  },
                  {
                    $gt: [
                      {
                        $ifNull: [
                          "$disabilityInfo.disabilities.difficultyWalking",
                          1,
                        ],
                      },
                      1,
                    ],
                  },
                  {
                    $gt: [
                      {
                        $ifNull: [
                          "$disabilityInfo.disabilities.difficultyRecalling",
                          1,
                        ],
                      },
                      1,
                    ],
                  },
                ],
              },
              else: false,
            },
          },
          learnerGender: { $ifNull: ["$learner.gender", "U"] },
          learnerAttendance: { $ifNull: ["$learner.attendance", 0] },
          schoolOwnership: { $ifNull: ["$school.ownership", "Unknown"] },
        },
      },
      {
        $group: {
          _id: { schoolCode: "$school.code", tranche: "$tranche" },
          createdAt: { $first: "$createdAt" },
          isPublicSchool: { $first: { $eq: ["$schoolOwnership", "Public"] } },
          totalLearners: { $sum: 1 },
          maleLearners: {
            $sum: { $cond: [{ $eq: ["$learnerGender", "M"] }, 1, 0] },
          },
          femaleLearners: {
            $sum: { $cond: [{ $eq: ["$learnerGender", "F"] }, 1, 0] },
          },
          disabledMaleLearners: {
            $sum: {
              $cond: [
                { $and: [{ $eq: ["$learnerGender", "M"] }, "$hasDisability"] },
                1,
                0,
              ],
            },
          },
          disabledFemaleLearners: {
            $sum: {
              $cond: [
                { $and: [{ $eq: ["$learnerGender", "F"] }, "$hasDisability"] },
                1,
                0,
              ],
            },
          },
          totalAttendance: { $sum: "$learnerAttendance" },
          accountedAmount: {
            $sum: { $ifNull: ["$accountability.amountAccounted", 0] },
          },
        },
      },
      {
        $group: {
          _id: "$_id.tranche",
          createdAt: { $first: "$createdAt" },
          totalSchools: { $sum: 1 },
          publicSchools: { $sum: { $cond: ["$isPublicSchool", 1, 0] } },
          totalLearners: { $sum: "$totalLearners" },
          maleLearners: { $sum: "$maleLearners" },
          femaleLearners: { $sum: "$femaleLearners" },
          disabledMaleLearners: { $sum: "$disabledMaleLearners" },
          disabledFemaleLearners: { $sum: "$disabledFemaleLearners" },
          totalAttendance: { $sum: "$totalAttendance" },
          accountedAmount: { $sum: "$accountedAmount" },
        },
      },
      {
        $addFields: {
          averageAttendance: {
            $cond: {
              if: { $gt: ["$totalLearners", 0] },
              then: { $divide: ["$totalAttendance", "$totalLearners"] },
              else: 0,
            },
          },
          totalDisabled: {
            $add: ["$disabledMaleLearners", "$disabledFemaleLearners"],
          },
        },
      },
      { $sort: { _id: -1 } },
    ];

    const stats = await CashTransfer.aggregate(pipeline);

    if (!stats || stats.length === 0) {
      return res
        .status(404)
        .json({ message: "No data found for the specified criteria" });
    }

    const currentTranche = tranche
      ? stats.find((stat) => stat._id === parseInt(tranche))
      : stats[0];

    if (!currentTranche) {
      return res.status(404).json({ message: "Tranche not found" });
    }

    const response = {
      totalSchools: { value: currentTranche.totalSchools || 0 },
      totalLearners: {
        value: currentTranche.totalLearners || 0,
        male: currentTranche.maleLearners || 0,
        female: currentTranche.femaleLearners || 0,
      },
      totalAmountDisbursed: {
        value: totalAmountDisbursed,
        currency: "SSP",
      },
      accountabilityRate: {
        value:
          totalAmountDisbursed > 0
            ? Number(
                (
                  (currentTranche.accountedAmount / totalAmountDisbursed) *
                  100
                ).toFixed(1)
              )
            : 0,
      },
      learnersWithDisabilities: {
        value: currentTranche.totalDisabled || 0,
        percentageOfTotalLearners:
          currentTranche.totalLearners > 0
            ? Number(
                (
                  (currentTranche.totalDisabled /
                    currentTranche.totalLearners) *
                  100
                ).toFixed(1)
              )
            : 0,
        male: currentTranche.disabledMaleLearners || 0,
        female: currentTranche.disabledFemaleLearners || 0,
      },
      averageAttendance: {
        value: Number((currentTranche.averageAttendance || 0).toFixed(1)),
      },
      publicSchools: {
        value: currentTranche.publicSchools || 0,
        percentageOfTotalSchools:
          currentTranche.totalSchools > 0
            ? Number(
                (
                  (currentTranche.publicSchools / currentTranche.totalSchools) *
                  100
                ).toFixed(1)
              )
            : 0,
      },
      latestTranche: {
        trancheNumber: currentTranche._id,
        startDate: currentTranche.createdAt,
      },
    };

    res.status(200).json(response);
  } catch (error) {
    console.error("Error fetching stats:", error);
    res.status(500).json({
      error: "Internal server error",
      message: error.message,
      details: process.env.NODE_ENV === "development" ? error.stack : undefined,
    });
  }
};

exports.getUniqueCtSchools = async (req, res) => {
  try {
    const { tranche, state, county, payam, year } = req.query;
    const matchConditions = {};

    if (state) {
      matchConditions["location.state10"] = state;
    }
    if (county) {
      matchConditions["location.county28"] = county;
    }
    if (payam) {
      matchConditions["location.payam28"] = payam;
    }
    if (tranche) {
      matchConditions.tranche = parseInt(tranche, 10);
    } else {
      const latestTranche = await CashTransfer.findOne()
        .sort({ tranche: -1 })
        .select("tranche");
      if (latestTranche) {
        matchConditions.tranche = latestTranche.tranche;
      }
    }

    if (year) {
      matchConditions.year = parseInt(year);
    }

    const schools = await CashTransfer.aggregate([
      {
        $match: matchConditions,
      },
      {
        $group: {
          _id: "$school.code",
          tranche: { $first: "$tranche" },
          year: { $first: "$year" },
          state10: { $first: "$location.state10" },
          county28: { $first: "$location.county28" },
          payam28: { $first: "$location.payam28" },
          schoolName: { $first: "$school.name" },
          schoolType: { $first: "$school.type" },
          schoolOwnership: { $first: "$school.ownership" },
          schoolCode: { $first: "$school.code" },
          amounts: { $first: "$amounts" },
          learnerCount: { $sum: 1 },
          validatedCount: {
            $sum: {
              $cond: [{ $eq: ["$validation.isValidated", true] }, 1, 0],
            },
          },
          notValidatedCount: {
            $sum: {
              $cond: [{ $ne: ["$validation.isValidated", true] }, 1, 0],
            },
          },
          totalAmountAccounted: {
            $sum: {
              $ifNull: ["$accountability.amountAccounted", 0],
            },
          },
          // Get the first valid date accounted
          firstDateAccounted: {
            $first: {
              $ifNull: ["$accountability.dateAccounted", "Not Accounted"],
            },
          },
        },
      },
      {
        $project: {
          _id: 0,
          tranche: 1,
          year: 1,
          state10: 1,
          county28: 1,
          payam28: 1,
          school: {
            name: "$schoolName",
            type: "$schoolType",
            ownership: "$schoolOwnership",
            code: "$schoolCode",
          },
          amounts: 1,
          learnerCount: 1,
          validatedCount: 1,
          notValidatedCount: 1,
          accountability: {
            amountAccounted: "$totalAmountAccounted",
            dateAccounted: "$firstDateAccounted",
          },
        },
      },
      { $sort: { "school.name": 1 } },
    ]);

    res.status(200).json({
      success: true,
      data: schools,
    });
  } catch (error) {
    console.error("Error fetching schools:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to fetch schools", error });
  }
};

exports.getLearnerByCode = async (req, res) => {
  try {
    const { code, tranche, year } = req.query;

    if (!code) {
      return res.status(400).json({
        success: false,
        message: "School code is required",
      });
    }

    // Build match conditions
    const matchConditions = {
      "school.code": code,
    };

    if (tranche) {
      matchConditions.tranche = parseInt(tranche);
    } else {
      const latestTranche = await CashTransfer.findOne()
        .sort({ tranche: -1 })
        .select("tranche");
      if (latestTranche) {
        matchConditions.tranche = latestTranche.tranche;
      }
    }

    if (year) {
      matchConditions.year = parseInt(year);
    }

    const pipeline = [
      {
        $match: matchConditions,
      },
      {
        $addFields: {
          disabilityInfo: { $arrayElemAt: ["$learner.disabilities", 0] },
        },
      },
      {
        $addFields: {
          hasDisability: {
            $or: [
              {
                $gt: [
                  {
                    $ifNull: [
                      "$disabilityInfo.disabilities.difficultySeeing",
                      1,
                    ],
                  },
                  1,
                ],
              },
              {
                $gt: [
                  {
                    $ifNull: [
                      "$disabilityInfo.disabilities.difficultyHearing",
                      1,
                    ],
                  },
                  1,
                ],
              },
              {
                $gt: [
                  {
                    $ifNull: [
                      "$disabilityInfo.disabilities.difficultyTalking",
                      1,
                    ],
                  },
                  1,
                ],
              },
              {
                $gt: [
                  {
                    $ifNull: [
                      "$disabilityInfo.disabilities.difficultySelfCare",
                      1,
                    ],
                  },
                  1,
                ],
              },
              {
                $gt: [
                  {
                    $ifNull: [
                      "$disabilityInfo.disabilities.difficultyWalking",
                      1,
                    ],
                  },
                  1,
                ],
              },
              {
                $gt: [
                  {
                    $ifNull: [
                      "$disabilityInfo.disabilities.difficultyRecalling",
                      1,
                    ],
                  },
                  1,
                ],
              },
            ],
          },
        },
      },
      {
        $lookup: {
          from: "ctcriterias",
          let: {
            learnerTranche: "$tranche",
            learnerClass: "$learner.classInfo.class",
            learnerGender: "$learner.gender",
            learnerHasDisability: "$hasDisability",
          },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ["$tranche", "$$learnerTranche"] },
                    { $eq: ["$isActive", true] },
                  ],
                },
              },
            },
            {
              $unwind: "$classes",
            },
            {
              $match: {
                $expr: {
                  $eq: ["$classes.className", "$$learnerClass"],
                },
              },
            },
            {
              $addFields: {
                requiresDisabilityForGender: {
                  $cond: [
                    { $eq: ["$$learnerGender", "M"] },
                    "$classes.requiresDisability.male",
                    "$classes.requiresDisability.female",
                  ],
                },
              },
            },
            {
              $match: {
                $expr: {
                  $or: [
                    { $eq: ["$requiresDisabilityForGender", false] },
                    {
                      $and: [
                        { $eq: ["$requiresDisabilityForGender", true] },
                        { $eq: ["$$learnerHasDisability", true] },
                      ],
                    },
                  ],
                },
              },
            },
            {
              $project: {
                amount: "$classes.amount",
                currency: 1,
              },
            },
          ],
          as: "criteriaMatch",
        },
      },
      {
        $addFields: {
          calculatedAmount: {
            $cond: [
              { $gt: [{ $size: "$criteriaMatch" }, 0] },
              { $arrayElemAt: ["$criteriaMatch.amount", 0] },
              0,
            ],
          },
          calculatedCurrency: {
            $cond: [
              { $gt: [{ $size: "$criteriaMatch" }, 0] },
              { $arrayElemAt: ["$criteriaMatch.currency", 0] },
              "SSP",
            ],
          },
        },
      },
      {
        $project: {
          _id: 1,
          tranche: 1,
          state10: "$location.state10",
          county28: "$location.county28",
          payam28: "$location.payam28",
          schoolName: "$school.name",
          schoolType: "$school.type",
          schoolOwnership: "$school.ownership",
          code: "$school.code",
          "learner.name": 1,
          "learner.learnerUniqueID": 1,
          "learner.reference": 1,
          "learner.classInfo": 1,
          "learner.gender": 1,
          "learner.attendance": 1,
          hasDisability: {
            $cond: [{ $eq: ["$hasDisability", true] }, "Yes", "No"],
          },
          amounts: {
            approved: {
              amount: "$calculatedAmount",
              currency: "$calculatedCurrency",
              isDisbursed: {
                $ifNull: ["$amounts.approved.isDisbursed", false],
              },
            },
          },
          accountability: 1,
          approval: 1,
          year: 1,
          validation: 1,
        },
      },
      { $sort: { "learner.name.firstName": 1 } },
    ];

    const learners = await CashTransfer.aggregate(pipeline);

    if (!learners || learners.length === 0) {
      return res.status(404).json({
        success: false,
        message: "No learners found for this school code",
      });
    }

    res.status(200).json({
      success: true,
      count: learners.length,
      data: learners,
    });
  } catch (error) {
    console.error("Error fetching learners:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch learners",
      error: error.message,
    });
  }
};

// Fetches disbursement data grouped by school for a specific year
exports.getDisbursementByYear = async (req, res) => {
  try {
    const { year } = req.query;

    if (!year) {
      return res
        .status(400)
        .json({ success: false, message: "Year is required" });
    }

    const parsedYear = parseInt(year);
    if (isNaN(parsedYear)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid year format" });
    }

    const pipeline = [
      {
        $match: { year: parsedYear },
      },
      {
        $group: {
          _id: "$school.code",
          schoolDetails: { $first: "$school" },
          disbursements: {
            $push: {
              tranche: "$tranche",
              learnerReference: "$learner.reference",
              amounts: "$amounts",
              heldBy: "$heldBy",
              paymentWitnesses: "$paymentWitnesses",
              approval: "$approval",
              accountability: "$accountability",
            },
          },
        },
      },
      {
        $project: {
          _id: 0,
          schoolCode: "$_id",
          schoolDetails: 1,
          disbursements: 1,
        },
      },
      { $sort: { "schoolDetails.name": 1 } },
    ];

    const results = await CashTransfer.aggregate(pipeline);

    if (!results || results.length === 0) {
      return res.status(404).json({
        success: false,
        message: "No disbursement data found for the specified year",
      });
    }

    res.status(200).json({
      success: true,
      count: results.length,
      data: results,
    });
  } catch (error) {
    console.error("Error fetching disbursement data by year:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch disbursement data",
      error: error.message,
    });
  }
};

exports.disburseCash = async (req, res) => {
  try {
    const { learnerId } = req.params;
    const { paymentWitnesses, dateDisbursed, disbursedBy } = req.body;

    // Find the active tranche from CTCriteria
    const activeCriteria = await CTCriteria.findOne({
      isActive: true,
      academicYear: new Date().getFullYear(),
    });
    if (!activeCriteria) {
      return res.status(404).json({ error: "No active tranche found" });
    }
    const tranche = activeCriteria.tranche;

    const learner = await SchoolData.findById(learnerId);
    if (!learner) {
      return res.status(404).json({ error: "Learner not found" });
    }

    const currentYear = new Date().getFullYear();

    // Find the record first, so a learner is never marked paid without one.
    // By learner link (older records: unique ID AND reference), not unique ID
    // alone, which repeats.
    const cashTransfer = await CashTransfer.findOne({
      $and: [{ year: currentYear, tranche }, recordsOf(learner)],
    });
    if (!cashTransfer) {
      return res.status(404).json({
        error:
          "Cash Transfer record not found for the current year and active tranche",
      });
    }

    // Update isDisbursed
    const disbursementIndex = learner.isDisbursed.findIndex(
      (d) => d.year === currentYear
    );

    if (disbursementIndex > -1) {
      learner.isDisbursed[disbursementIndex].disbursed = true;
      if (paymentWitnesses) {
        learner.isDisbursed[disbursementIndex].paymentWitnesses =
          paymentWitnesses;
      }
    } else {
      learner.isDisbursed.push({
        year: currentYear,
        disbursed: true,
        paymentWitnesses: paymentWitnesses || "",
      });
    }

    await learner.save();

    if (!cashTransfer.learner.learnerId) cashTransfer.learner.learnerId = learner._id;

    // Update disbursement status in CashTransfer collection
    cashTransfer.amounts.approved.isDisbursed = true;

    // update payment witnesses
    if (paymentWitnesses) {
      cashTransfer.paymentWitnesses = paymentWitnesses;
    }

    // update date disbursed and disbursed by
    if (dateDisbursed) {
      cashTransfer.amounts.approved.dateDisbursed = dateDisbursed;
    }
    if (disbursedBy) {
      cashTransfer.amounts.approved.disbursedBy = disbursedBy;
    }

    await cashTransfer.save();

    res.status(200).json("Disbursement successful");
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

// Download CT data in batches filtered by state10 and current year
// Accepts body: { state10: string, lastId?: string, page?: number, limit?: number }
// Returns up to 5000 records per call with minimal projection
exports.downloadCTBatch = async (req, res) => {
  try {
    const { state10, lastId, year } = req.body || {};
    let { page = 1, limit = 5000 } = req.body || {};

    if (!state10) {
      return res.status(400).json({
        success: false,
        message: "state10 is required in the request body",
      });
    }

    limit = Math.min(parseInt(limit, 10) || 5000, 5000);
    page = parseInt(page, 10) || 1;

    // Year chosen on the dashboard, current year by default
    const currentYear = parseInt(year, 10) || new Date().getFullYear();

    const match = {
      "location.state10": state10,
      year: currentYear,
    };

    const projection = {
      _id: 1,
      tranche: 1,
      year: 1,
      "location.state10": 1,
      "location.county28": 1,
      "location.payam28": 1,
      "school.name": 1,
      "learner.classInfo.class": 1,
      "school.code": 1,
      "school.type": 1,
      "learner.dob": 1,
      "learner.gender": 1,
      "learner.name.firstName": 1,
      "learner.name.middleName": 1,
      "learner.name.lastName": 1,
      "learner.learnerUniqueID": 1,
      "learner.reference": 1,
      "learner.disabilities": 1,
      "validation.isValidated": 1,
      "validation.invalidationReason": 1,
      "validation.finalSerialCtefNumber": 1,
      "amounts.approved.isDisbursed": 1,
    };

    const sort = { _id: 1 };
    let query = CashTransfer.find(match)
      .select(projection)
      .sort(sort)
      .limit(limit);

    // Prefer keyset pagination when lastId is provided
    if (lastId) {
      if (!mongoose.Types.ObjectId.isValid(lastId)) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid lastId" });
      }
      query = CashTransfer.find({
        ...match,
        _id: { $gt: new mongoose.Types.ObjectId(lastId) },
      })
        .select(projection)
        .sort(sort)
        .limit(limit);
    } else if (page && page > 1) {
      const skip = (page - 1) * limit;
      query = CashTransfer.find(match)
        .select(projection)
        .sort(sort)
        .skip(skip)
        .limit(limit);
    }

    // Execute both queries in parallel for better performance
    const [docs, criteriaData] = await Promise.all([
      query.lean(),
      // Pre-fetch all active criteria to avoid multiple queries
      CTCriteria.find({ isActive: true, academicYear: currentYear }).lean(),
    ]);

    // Early return if no documents found
    if (!docs.length) {
      return res.status(200).json({
        success: true,
        count: 0,
        limit,
        page: lastId ? undefined : page,
        nextLastId: null,
        hasMore: false,
        year: currentYear,
        data: [],
      });
    }

    // Create optimized lookup map for criteria by tranche and class
    const criteriaMap = new Map();
    for (const criteria of criteriaData) {
      for (const classInfo of criteria.classes) {
        const key = `${criteria.tranche}-${classInfo.className}`;
        criteriaMap.set(key, {
          amount: classInfo.amount,
          currency: criteria.currency,
          requiresDisability: classInfo.requiresDisability,
        });
      }
    }

    // Optimized disability check function
    const hasDisability = (disabilities) => {
      if (!disabilities?.[0]?.disabilities) return false;
      const disabilityData = disabilities[0].disabilities;
      // Use for...in loop for better performance on objects
      for (const key in disabilityData) {
        if (disabilityData[key] > 1) return true;
      }
      return false;
    };

    // e.g. "Seeing, Walking": difficulties scored above 1 (some difficulty)
    const disabilityTypes = (disabilities) => {
      const d = disabilities?.[0]?.disabilities || {};
      return Object.keys(d)
        .filter((k) => d[k] > 1)
        .map((k) => k.replace(/^difficulty/, "").replace(/([a-z])([A-Z])/g, "$1 $2"))
        .join(", ");
    };

    // Pre-calculate disability status for all learners to avoid repeated calculations
    const disabilityCache = new Map();

    // Process documents with optimized calculations
    const processedData = new Array(docs.length);
    for (let i = 0; i < docs.length; i++) {
      const { _id, ...doc } = docs[i];
      const learner = doc.learner;
      const criteriaKey = `${doc.tranche}-${learner?.classInfo?.class}`;
      const criteria = criteriaMap.get(criteriaKey);

      let approvedAmount = 0;
      let currency = "SSP";

      if (criteria && learner) {
        const gender = learner.gender;

        // Use cache for disability check to avoid repeated calculations
        let learnerHasDisability = false;
        if (learner.disabilities) {
          const disabilityKey = JSON.stringify(learner.disabilities);
          if (disabilityCache.has(disabilityKey)) {
            learnerHasDisability = disabilityCache.get(disabilityKey);
          } else {
            learnerHasDisability = hasDisability(learner.disabilities);
            disabilityCache.set(disabilityKey, learnerHasDisability);
          }
        }

        // Optimized qualification check
        const qualifies =
          (gender === "F" && !criteria.requiresDisability.female) ||
          (gender === "M" &&
            (!criteria.requiresDisability.male || learnerHasDisability));

        if (qualifies) {
          approvedAmount = criteria.amount;
          currency = criteria.currency;
        }
      }

      // Create optimized output object without spread operator for better performance
      processedData[i] = {
        tranche: doc.tranche,
        year: doc.year,
        location: doc.location,
        school: doc.school,
        learner: {
          dob: learner?.dob,
          name: learner?.name,
          learnerUniqueID: learner?.learnerUniqueID,
          reference: learner?.reference,
          classInfo: learner?.classInfo,
          gender: learner?.gender,
          hasDisability: hasDisability(learner?.disabilities),
          disabilityTypes: disabilityTypes(learner?.disabilities),
        },
        validation: doc.validation,
        amounts: {
          approved: {
            amount: approvedAmount,
            currency: currency,
            isDisbursed: doc.amounts?.approved?.isDisbursed || false,
          },
        },
      };
    }

    const countFetched = docs.length;
    const nextLastId =
      countFetched > 0 ? String(docs[countFetched - 1]._id) : null;

    // Determine if there may be more records
    let hasMore = false;
    if (countFetched === limit) {
      // Check existence of at least one more document
      const moreFilter = lastId
        ? { ...match, _id: { $gt: new mongoose.Types.ObjectId(nextLastId) } }
        : { ...match, _id: { $gt: docs[countFetched - 1]._id } };
      hasMore = !!(await CashTransfer.exists(moreFilter));
    }

    // Additional safety: if we're using page-based pagination and got fewer records than limit,
    // we can be confident there are no more records
    if (!lastId && countFetched < limit) {
      hasMore = false;
    }

    return res.status(200).json({
      success: true,
      count: countFetched,
      limit,
      page: lastId ? undefined : page,
      nextLastId,
      hasMore,
      // Include current year for reference
      year: currentYear,
      data: processedData,
    });
  } catch (error) {
    console.error("Error downloading CT batch:", error);
    return res
      .status(500)
      .json({ success: false, message: "Internal server error" });
  }
};
