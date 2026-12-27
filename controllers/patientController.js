const Patient = require("../models/Patient");
const User = require("../models/User");
const Visit = require("../models/Visit");
const VisitParameterResult = require("../models/VisitParameterResult");
const VisitSelectedContent = require("../models/VisitSelectedContent");
const Report = require("../models/Report");
const { isAdminUser } = require("../middleware/authMiddleware");

// Normalize mobile number into a canonical comparison key (last 10 digits when >= 10 digits)
const normalizeMobile = (raw) => {
  const digits = String(raw || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.length > 10) return digits.slice(-10);
  return digits;
};

// In-process lock to prevent race-condition duplicates on concurrent requests for the same mobile
const inFlightMobileCreates = new Set();

// Find an existing patient whose mobile number normalizes to the same value
const findDuplicateByMobile = async (rawMobile, excludeId = null) => {
  const normalized = normalizeMobile(rawMobile);
  if (!normalized || normalized.length < 7) return null;

  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Match either stored mobile_normalized or legacy mobile numbers ending with the normalized digits
  const tailRegex = new RegExp(`${escaped.split("").join("\\D*")}$`);
  const query = {
    $or: [
      { mobile_normalized: normalized },
      { mobile: String(rawMobile || "").trim() },
      { mobile: tailRegex },
    ],
  };
  if (excludeId) {
    query._id = { $ne: excludeId };
  }

  const candidates = await Patient.find(query)
    .select("_id patient_code name mobile mobile_normalized age gender createdAt registered_by")
    .sort({ createdAt: 1 })
    .limit(10)
    .lean();

  return candidates.find((p) => normalizeMobile(p.mobile_normalized || p.mobile) === normalized) || null;
};

// Returns true when the requesting user is allowed to access the given patient.
// Admins can access every patient; non-admin members may only access patients
// they personally registered (registered_by === user._id).
const canAccessPatient = (req, patient) => {
  if (!patient) return false;
  if (isAdminUser(req.user)) return true;
  const registeredById =
    patient.registered_by?._id?.toString() ||
    patient.registered_by?.toString();
  return registeredById === String(req.user._id);
};

// @desc Get patients (scoped by role/franchise or member filter) with latest visit stats
// @route GET /api/v1/patients
exports.getPatients = async (req, res) => {
  try {
    const { search, registered_by } = req.query;
    let query = { ...req.franchiseFilter };

    // Non-admin members can never override the scope with a registered_by
    // query param (prevents fetching other members' patients via URL/API).
    if (registered_by && isAdminUser(req.user)) {
      query.registered_by = registered_by;
    }

    if (search) {
      query.$or = [
        { name: { $regex: search, $options: "i" } },
        { patient_code: { $regex: search, $options: "i" } },
        { mobile: { $regex: search, $options: "i" } },
        { email: { $regex: search, $options: "i" } },
      ];
    }

    const patients = await Patient.find(query)
      .populate("registered_by", "fullName email username role phoneNumber mobileNumber")
      .sort({ createdAt: -1 });

    if (patients.length === 0) {
      return res.json({ success: true, count: 0, data: [] });
    }

    const patientIds = patients.map((p) => p._id);
    const latestVisits = await Visit.aggregate([
      { $match: { patient_id: { $in: patientIds } } },
      { $sort: { createdAt: -1 } },
      {
        $group: {
          _id: "$patient_id",
          latest_status: { $first: "$status" },
          latest_visit_date: { $first: "$visit_date" },
          total_visits: { $sum: 1 },
          latest_visit_id: { $first: "$_id" },
        },
      },
    ]);
    const visitMap = new Map(latestVisits.map((v) => [v._id.toString(), v]));

    const enrichedPatients = patients.map((p) => {
      const vInfo = visitMap.get(p._id.toString());
      return {
        ...p.toObject(),
        latest_status: vInfo ? vInfo.latest_status : "REGISTERED",
        total_visits: vInfo ? vInfo.total_visits : 0,
        latest_visit_date: vInfo ? vInfo.latest_visit_date : null,
        latest_visit_id: vInfo ? vInfo.latest_visit_id : null,
      };
    });

    return res.json({ success: true, count: enrichedPatients.length, data: enrichedPatients });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Get single patient details with complete visit & report history
// @route GET /api/v1/patients/:id
exports.getPatientById = async (req, res) => {
  try {
    const patient = await Patient.findById(req.params.id).populate(
      "registered_by",
      "fullName email username role phoneNumber mobileNumber"
    );

    if (!patient) {
      return res.status(404).json({ success: false, message: "Patient not found" });
    }

    // Enforce ownership: non-admin members can only view their own patients
    if (!canAccessPatient(req, patient)) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to view this patient",
      });
    }

    // Fetch all visits for this patient
    const visits = await Visit.find({ patient_id: patient._id })
      .populate("consultant_id", "fullName email username role")
      .sort({ createdAt: -1 });

    // Aggregate metrics for each visit in history
    const visitHistory = await Promise.all(
      visits.map(async (v) => {
        const results = await VisitParameterResult.find({ visit_id: v._id });
        const totalParams = results.length;
        const abnormalParams = results.filter(
          (r) => r.result_type === "LOW" || r.result_type === "HIGH"
        ).length;
        const normalParams = results.filter((r) => r.result_type === "NORMAL").length;

        const selectedContentCount = await VisitSelectedContent.countDocuments({
          visit_id: v._id,
          is_selected: true,
        });

        const reports = await Report.find({ visit_id: v._id }).sort({ createdAt: -1 });

        return {
          _id: v._id,
          visit_date: v.visit_date || v.createdAt,
          next_visit_date: v.next_visit_date || v.report_snapshot?.next_visit_date || null,
          createdAt: v.createdAt,
          status: v.status,
          consultant: v.consultant_id,
          report_type: "Quantum Full Body Resonance Analysis",
          total_parameters: totalParams,
          normal_parameters: normalParams,
          abnormal_parameters: abnormalParams,
          selected_content_count: selectedContentCount,
          reports: reports,
          latest_report_id: reports.length > 0 ? reports[0]._id : null,
          disclaimer: v.report_snapshot?.disclaimer || null,
          // Scan pricing snapshot (name/amount) captured at scan creation time
          scan_pricing: v.scan_pricing || null,
          scan_pricing_id: v.scan_pricing?.pricing_id || null,
          scan_pricing_name: v.scan_pricing?.name || "",
          scan_amount: v.scan_pricing?.amount ?? null,
        };
      })
    );

    return res.json({
      success: true,
      data: {
        patient,
        visits: visitHistory,
        stats: {
          total_scans: visitHistory.length,
          last_scan_date: visitHistory.length > 0 ? visitHistory[0].visit_date : null,
          latest_status: visitHistory.length > 0 ? visitHistory[0].status : "REGISTERED",
        },
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Check if a mobile number is already registered before creating a client
// @route GET /api/v1/patients/check-mobile?mobile=...
exports.checkMobileDuplicate = async (req, res) => {
  try {
    const { mobile, excludeId } = req.query;
    const normalized = normalizeMobile(mobile);
    if (!normalized || normalized.length < 7) {
      return res.json({ success: true, exists: false, duplicate: null });
    }

    const existing = await findDuplicateByMobile(mobile, excludeId || null);
    if (!existing) {
      return res.json({ success: true, exists: false, duplicate: null });
    }

    const isOwnRecord =
      isAdminUser(req.user) ||
      String(existing.registered_by || "") === String(req.user._id);

    const warningMessage = `This mobile number is already registered. Existing Client ID: ${existing.patient_code}. Please check the existing client record before proceeding.`;

    return res.json({
      success: true,
      exists: true,
      message: warningMessage,
      duplicate: {
        _id: isOwnRecord ? existing._id : undefined,
        patient_code: existing.patient_code,
        name: existing.name,
        mobile: existing.mobile,
        age: existing.age,
        gender: existing.gender,
        createdAt: existing.createdAt,
        is_own_record: isOwnRecord,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc Create new patient (Franchise Member only)
// @route POST /api/v1/patients
exports.createPatient = async (req, res) => {
  const normalizedMobile = normalizeMobile(req.body?.mobile);
  let lockAcquired = false;

  try {
    const {
      name,
      age,
      gender,
      mobile,
      dob,
      email,
      weight,
      weight_unit,
      height,
      height_unit,
      address,
    } = req.body;

    if (!name || !age || !gender || !mobile) {
      return res.status(400).json({
        success: false,
        message: "Name, age, gender, and mobile are required",
      });
    }

    if (!normalizedMobile || normalizedMobile.length < 10) {
      return res.status(400).json({
        success: false,
        message: "Please enter a valid 10-digit mobile number",
      });
    }

    // Concurrency guard: prevent simultaneous requests for the exact same mobile
    if (inFlightMobileCreates.has(normalizedMobile)) {
      return res.status(409).json({
        success: false,
        code: "CONCURRENT_DUPLICATE_MOBILE",
        message: "A registration for this mobile number is already in progress. Please wait and check existing records.",
      });
    }
    inFlightMobileCreates.add(normalizedMobile);
    lockAcquired = true;

    // Duplicate mobile number detection
    const existingPatient = await findDuplicateByMobile(mobile);
    if (existingPatient) {
      const isOwnRecord =
        isAdminUser(req.user) ||
        String(existingPatient.registered_by || "") === String(req.user._id);

      return res.status(409).json({
        success: false,
        code: "DUPLICATE_MOBILE",
        message: `This mobile number is already registered. Existing Client ID: ${existingPatient.patient_code}. Please check the existing client record before proceeding.`,
        existing_patient: {
          _id: isOwnRecord ? existingPatient._id : undefined,
          patient_code: existingPatient.patient_code,
          name: existingPatient.name,
          mobile: existingPatient.mobile,
          age: existingPatient.age,
          gender: existingPatient.gender,
          is_own_record: isOwnRecord,
        },
      });
    }

    // Weight and height validations if provided
    const parsedWeight = weight !== undefined && weight !== "" && weight !== null ? Number(weight) : null;
    const parsedHeight = height !== undefined && height !== "" && height !== null ? Number(height) : null;

    if (parsedWeight !== null && (isNaN(parsedWeight) || parsedWeight <= 0 || parsedWeight > 500)) {
      return res.status(400).json({
        success: false,
        message: "Weight must be a valid positive number up to 500",
      });
    }

    if (parsedHeight !== null && (isNaN(parsedHeight) || parsedHeight <= 0 || parsedHeight > 300)) {
      return res.status(400).json({
        success: false,
        message: "Height must be a valid positive number up to 300",
      });
    }

    // Generate next unique patient_code safely (with collision retry)
    let patient = null;
    let baseCount = await Patient.countDocuments();
    for (let attempt = 0; attempt < 5; attempt++) {
      const nextSeq = (baseCount + 1 + attempt).toString().padStart(4, "0");
      const patient_code = `P${nextSeq}`;
      try {
        patient = await Patient.create({
          patient_code,
          name: String(name).trim(),
          age: Number(age),
          gender,
          mobile: String(mobile).trim(),
          mobile_normalized: normalizedMobile,
          dob: dob ? new Date(dob) : null,
          email: email ? String(email).trim().toLowerCase() : "",
          weight: parsedWeight,
          weight_unit: weight_unit || "kg",
          height: parsedHeight,
          height_unit: height_unit || "cm",
          address: address ? String(address).trim() : "",
          registered_by: req.user._id,
          franchise_id: req.user.franchise_id || null,
        });
        break;
      } catch (createErr) {
        if (createErr?.code === 11000 && attempt < 4) {
          continue;
        }
        throw createErr;
      }
    }

    const populatedPatient = await Patient.findById(patient._id).populate(
      "registered_by",
      "fullName email username role phoneNumber mobileNumber"
    );

    return res.status(201).json({ success: true, data: populatedPatient });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  } finally {
    if (lockAcquired && normalizedMobile) {
      inFlightMobileCreates.delete(normalizedMobile);
    }
  }
};

// @desc Update existing patient
// @route PUT /api/v1/patients/:id
exports.updatePatient = async (req, res) => {
  try {
    const patient = await Patient.findById(req.params.id);
    if (!patient) {
      return res.status(404).json({ success: false, message: "Patient not found" });
    }

    // Enforce ownership: non-admin members can only update their own patients
    if (!canAccessPatient(req, patient)) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to update this patient",
      });
    }

    const {
      name,
      age,
      gender,
      mobile,
      dob,
      email,
      weight,
      weight_unit,
      height,
      height_unit,
      address,
    } = req.body;

    const updates = {};
    if (name !== undefined) updates.name = String(name).trim();
    if (age !== undefined) updates.age = Number(age);
    if (gender !== undefined) updates.gender = gender;
    if (mobile !== undefined) {
      const normalized = normalizeMobile(mobile);
      if (normalized && normalized.length >= 7) {
        const collision = await findDuplicateByMobile(mobile, req.params.id);
        if (collision) {
          return res.status(409).json({
            success: false,
            code: "DUPLICATE_MOBILE",
            message: `This mobile number is already registered. Existing Client ID: ${collision.patient_code}. Please check the existing client record before proceeding.`,
          });
        }
      }
      updates.mobile = String(mobile).trim();
      updates.mobile_normalized = normalized;
    }
    if (dob !== undefined) updates.dob = dob ? new Date(dob) : null;
    if (email !== undefined) updates.email = String(email).trim().toLowerCase();

    if (weight !== undefined) {
      const parsedWeight = weight !== "" && weight !== null ? Number(weight) : null;
      if (parsedWeight !== null && (isNaN(parsedWeight) || parsedWeight <= 0 || parsedWeight > 500)) {
        return res.status(400).json({ success: false, message: "Weight must be a valid positive number up to 500" });
      }
      updates.weight = parsedWeight;
    }
    if (weight_unit !== undefined) updates.weight_unit = weight_unit || "kg";

    if (height !== undefined) {
      const parsedHeight = height !== "" && height !== null ? Number(height) : null;
      if (parsedHeight !== null && (isNaN(parsedHeight) || parsedHeight <= 0 || parsedHeight > 300)) {
        return res.status(400).json({ success: false, message: "Height must be a valid positive number up to 300" });
      }
      updates.height = parsedHeight;
    }
    if (height_unit !== undefined) updates.height_unit = height_unit || "cm";

    if (address !== undefined) updates.address = String(address).trim();

    const updatedPatient = await Patient.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true }
    ).populate("registered_by", "fullName email username role phoneNumber mobileNumber");

    return res.json({ success: true, data: updatedPatient });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
};

// @desc Delete patient
// @route DELETE /api/v1/patients/:id
exports.deletePatient = async (req, res) => {
  try {
    const patient = await Patient.findById(req.params.id);
    if (!patient) {
      return res.status(404).json({ success: false, message: "Patient not found" });
    }

    // Enforce ownership: non-admin members can only delete their own patients
    if (!canAccessPatient(req, patient)) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to delete this patient",
      });
    }

    await Patient.findByIdAndDelete(req.params.id);
    return res.json({ success: true, message: "Patient record deleted successfully" });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};



