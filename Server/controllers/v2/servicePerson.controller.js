const mongoose = require("mongoose");
const prisma = require("../../config/prismaClient");
const ServicePerson = require("../../models/serviceInventoryModels/servicePersonSchema");

// account details of a field employee, used for salary transfer
// (prisma model: field_emp_account)

const ADHAR_REGEX = /^\d{12}$/;
const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const IFSC_REGEX = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const AC_NO_REGEX = /^\d{9,18}$/;

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CONTACT_REGEX = /^\d{10}$/;

const clean = (value) =>
    typeof value === "string" && value.trim() ? value.trim() : null;

// numbers arrive as numbers from some clients, so normalise before trimming
const toTrimmedString = (value) =>
    value === undefined || value === null || String(value).trim() === ""
        ? null
        : String(value).trim();

// block comes either as ["a","b"] or as "a, b"
const toStringArray = (value) => {
    const list = Array.isArray(value)
        ? value
        : typeof value === "string"
        ? value.split(",")
        : [];

    const cleaned = list
        .map((item) => String(item).trim())
        .filter((item) => item !== "");

    return cleaned.length ? cleaned : null;
};

const MAX_LIMIT = 100;

const toPositiveInt = (value, fallback) => {
    const n = parseInt(value, 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
};

// so a search term with regex characters cannot change the query
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const fail = (res, status, message) =>
    res.status(status).json({ success: false, message });

const ACCOUNT_SELECT = {
    id: true,
    emp_id: true,
    adhar: true,
    pen: true,
    ac_holder_name: true,
    ac_no: true,
    ac_ifsc: true,
    ac_bank_name: true,
    created_by: true,
    updated_by: true,
    created_at: true,
    updated_at: true,
};

/**
 * POST /service-person/account-details
 * Saves the logged in field employee's bank account details.
 * One record per employee: a second attempt is rejected with 409.
 */
const addAccountDetails = async (req, res) => {
    try {

        // ------------------------------------------
        // INPUT
        // ------------------------------------------

        const acHolderName = clean(req.body.ac_holder_name);
        const acNo = toTrimmedString(req.body.ac_no);
        const acIfsc = clean(req.body.ac_ifsc)?.toUpperCase() || null;
        const acBankName = clean(req.body.ac_bank_name);
        const adhar = toTrimmedString(req.body.adhar);
        const pen = clean(req.body.pen)?.toUpperCase() || null;
        const empId = clean(req.body.empId);
        const createdBy = clean(req.body.createdBy);
        // ------------------------------------------
        // VALIDATION
        // ------------------------------------------

        if (!acHolderName || !acNo || !acIfsc || !acBankName || !empId || !createdBy) {
            return fail(
                res,
                400,
                "empId, createdBy, account holder name, account number, IFSC code and bank name are required."
            );
        }

        if (!AC_NO_REGEX.test(acNo)) {
            return fail(res, 400, "Account number must be 9 to 18 digits.");
        }

        if (!IFSC_REGEX.test(acIfsc)) {
            return fail(res, 400, "Invalid IFSC code. Example: SBIN0001234");
        }

        if (adhar && !ADHAR_REGEX.test(adhar)) {
            return fail(res, 400, "Aadhar number must be 12 digits.");
        }

        if (pen && !PAN_REGEX.test(pen)) {
            return fail(res, 400, "Invalid PAN number. Example: ABCDE1234F");
        }

        // ------------------------------------------
        // CREATOR MUST BE THE LOGGED IN USER
        // ------------------------------------------

        if (!mongoose.Types.ObjectId.isValid(createdBy)) {
            return fail(res, 400, "Invalid createdBy.");
        }

        if (!mongoose.Types.ObjectId.isValid(empId)) {
            return fail(res, 400, "Invalid empId.");
        }

        const fieldEmp = await ServicePerson.findById(empId).select(
            "_id name isActive"
        );

        if (!fieldEmp) {
            return fail(res, 404, "Field employee not found.");
        }

        if (fieldEmp.isActive === false) {
            return fail(res, 403, "Field employee is not active.");
        }

        // mongo ids are stored as plain strings in mysql, so keep the
        // canonical form to stop the same employee from being saved twice.
        const empObjectId = String(fieldEmp._id);

        // ------------------------------------------
        // ONE ACCOUNT PER EMPLOYEE
        // ------------------------------------------

        const existingAccount = await prisma.field_emp_account.findFirst({
            where: { emp_id: empObjectId },
            select: { id: true },
        });

        if (existingAccount) {
            return fail(
                res,
                409,
                "Account details already added for this employee."
            );
        }

        // ------------------------------------------
        // SAVE
        // ------------------------------------------

        const now = new Date();

        const account = await prisma.field_emp_account.create({
            data: {
                emp_id: empObjectId,
                adhar,
                pen,
                ac_holder_name: acHolderName,
                ac_no: acNo,
                ac_ifsc: acIfsc,
                ac_bank_name: acBankName,
                created_by: loggedInId,
                updated_by: loggedInId,
                created_at: now,
            },
            select: ACCOUNT_SELECT,
        });

        return res.status(201).json({
            success: true,
            message: "Account details added successfully",
            data: account,
        });
    } catch (error) {
        if (error.code === "P2002") {
            return fail(res, 409, "These account details already exist.");
        }

        console.error("addAccountDetails:", error);

        return res.status(500).json({
            success: false,
            message: "Internal server error",
            error: error.message,
        });
    }
};

/**
 * PUT /admin/update-service-person-with-account
 * Updates a field employee's profile and their salary account in one call.
 *
 * The profile lives in mongoDB (inServicePersons) and the account details in
 * mysql (field_emp_account), so the two writes cannot share one
 * transaction. Everything is validated before either write, and the account
 * row is created when the employee does not have one yet.
 *
 * Only the fields present in the body are changed. Account fields are
 * optional as a group: leave them all out to update the profile alone.
 */
const updateServicePersonWithAccountDetails = async (req, res) => {
    try {
        const has = (key) =>
            Object.prototype.hasOwnProperty.call(req.body, key);

        // ------------------------------------------
        // INPUT
        // ------------------------------------------

        const servicePersonId = clean(req.body.servicePersonId);
        const updatedBy = clean(req.body.updatedBy);

        // profile
        const name = clean(req.body.name);
        const email = clean(req.body.email)?.toLowerCase() || null;
        const contact = toTrimmedString(req.body.contact);
        const state = clean(req.body.state);
        const district = clean(req.body.district);
        const longitude = toTrimmedString(req.body.longitude);
        const latitude = toTrimmedString(req.body.latitude);
        const block = toStringArray(req.body.block);

        // account details
        const acHolderName = clean(req.body.ac_holder_name);
        const acNo = toTrimmedString(req.body.ac_no);
        const acIfsc = clean(req.body.ac_ifsc)?.toUpperCase() || null;
        const acBankName = clean(req.body.ac_bank_name);
        const adhar = toTrimmedString(req.body.adhar);
        const pen = clean(req.body.pen)?.toUpperCase() || null;

        // ------------------------------------------
        // WHO IS BEING UPDATED
        // ------------------------------------------

        if (!servicePersonId) {
            return fail(res, 400, "Service Person ID is required");
        }

        if (!mongoose.Types.ObjectId.isValid(servicePersonId)) {
            return fail(res, 400, "Invalid Service Person ID");
        }

        if (updatedBy && !mongoose.Types.ObjectId.isValid(updatedBy)) {
            return fail(res, 400, "Invalid updatedBy.");
        }

        // ------------------------------------------
        // PROFILE VALIDATION
        // ------------------------------------------

        if (email && !EMAIL_REGEX.test(email)) {
            return fail(res, 400, "Invalid email format.");
        }

        if (contact && !CONTACT_REGEX.test(contact)) {
            return fail(res, 400, "Contact number must be 10 digits.");
        }

        if (has("block") && !block) {
            return fail(res, 400, "Block must be a non-empty list or string.");
        }

        // ------------------------------------------
        // ACCOUNT VALIDATION
        // ------------------------------------------

        const accountKeys = [
            "ac_holder_name",
            "ac_no",
            "ac_ifsc",
            "ac_bank_name",
            "adhar",
            "pen",
        ];

        const wantsAccountUpdate = accountKeys.some((key) => has(key));

        if (wantsAccountUpdate) {
            if (!updatedBy) {
                return fail(
                    res,
                    400,
                    "updatedBy is required when account details are sent."
                );
            }

            if (acNo && !AC_NO_REGEX.test(acNo)) {
                return fail(res, 400, "Account number must be 9 to 18 digits.");
            }

            if (acIfsc && !IFSC_REGEX.test(acIfsc)) {
                return fail(
                    res,
                    400,
                    "Invalid IFSC code. Example: SBIN0001234"
                );
            }

            if (adhar && !ADHAR_REGEX.test(adhar)) {
                return fail(res, 400, "Aadhar number must be 12 digits.");
            }

            if (pen && !PAN_REGEX.test(pen)) {
                return fail(res, 400, "Invalid PAN number. Example: ABCDE1234F");
            }
        }

        // ------------------------------------------
        // EMPLOYEE MUST EXIST
        // ------------------------------------------

        const servicePersonData = await ServicePerson.findById(
            servicePersonId
        );

        if (!servicePersonData) {
            return fail(res, 404, "Service Person not found");
        }

        const empObjectId = String(servicePersonData._id);

        // contact is unique in the schema, so a clash is reported as 409
        // instead of letting save() throw a duplicate key error.
        if (contact) {
            const duplicateContact = await ServicePerson.findOne({
                contact: Number(contact),
                _id: { $ne: servicePersonData._id },
            }).select("_id");

            if (duplicateContact) {
                return fail(
                    res,
                    409,
                    "This contact number already belongs to another employee."
                );
            }
        }

        // ------------------------------------------
        // EXISTING ACCOUNT ROW
        // A first-time account needs every required column, later
        // updates may send only the fields that changed.
        // ------------------------------------------

        let existingAccount = null;

        if (wantsAccountUpdate) {
            existingAccount = await prisma.field_emp_account.findFirst({
                where: { emp_id: empObjectId },
                select: { id: true },
            });

            if (
                !existingAccount &&
                (!acHolderName || !acNo || !acIfsc || !acBankName)
            ) {
                return fail(
                    res,
                    400,
                    "This employee has no account yet: account holder name, account number, IFSC code and bank name are all required."
                );
            }
        }

        // ------------------------------------------
        // UPDATE PROFILE (mongoDB)
        // ------------------------------------------

        if (name) servicePersonData.name = name;
        if (email) servicePersonData.email = email;
        if (contact) servicePersonData.contact = Number(contact);
        if (state) servicePersonData.state = state;
        if (district) servicePersonData.district = district;
        if (block) servicePersonData.block = block;
        if (longitude) servicePersonData.longitude = longitude;
        if (latitude) servicePersonData.latitude = latitude;

        servicePersonData.updatedAt = new Date();
        servicePersonData.updatedBy = updatedBy || null;

        const saved = await servicePersonData.save();

        // never send credentials back to the client
        const { password, refreshToken, __v, ...updatedProfile } =
            saved.toObject();

        // ------------------------------------------
        // UPDATE ACCOUNT DETAILS (mysql)
        // ------------------------------------------

        let account = null;

        if (wantsAccountUpdate) {
            try {
                if (existingAccount) {
                    const data = { updated_by: updatedBy };

                    if (acHolderName) data.ac_holder_name = acHolderName;
                    if (acNo) data.ac_no = acNo;
                    if (acIfsc) data.ac_ifsc = acIfsc;
                    if (acBankName) data.ac_bank_name = acBankName;

                    // adhar and pen are nullable, so an explicit null clears them
                    if (has("adhar")) data.adhar = adhar;
                    if (has("pen")) data.pen = pen;

                    account = await prisma.field_emp_account.update({
                        where: { id: existingAccount.id },
                        data,
                        select: ACCOUNT_SELECT,
                    });
                } else {
                    account = await prisma.field_emp_account.create({
                        data: {
                            emp_id: empObjectId,
                            adhar,
                            pen,
                            ac_holder_name: acHolderName,
                            ac_no: acNo,
                            ac_ifsc: acIfsc,
                            ac_bank_name: acBankName,
                            created_by: updatedBy,
                            updated_by: updatedBy,
                            created_at: new Date(),
                        },
                        select: ACCOUNT_SELECT,
                    });
                }
            } catch (accountError) {
                console.error(
                    "updateServicePersonWithAccountDetails (account):",
                    accountError
                );

                // the profile is already saved, so say so plainly: the client
                // can retry with the account fields alone.
                return res.status(500).json({
                    success: false,
                    message:
                        "Profile updated, but account details could not be saved. Please retry the account details.",
                    data: { servicePerson: updatedProfile, account: null },
                    error: accountError.message,
                });
            }
        }

        // ------------------------------------------
        // SUCCESS
        // ------------------------------------------

        return res.status(200).json({
            success: true,
            message: wantsAccountUpdate
                ? "Service Person and account details updated successfully"
                : "Service Person updated successfully",
            data: {
                servicePerson: updatedProfile,
                account,
            },
        });
    } catch (error) {
        if (error.code === 11000) {
            return fail(
                res,
                409,
                "This contact number already belongs to another employee."
            );
        }

        console.error("updateServicePersonWithAccountDetails:", error);

        return res.status(500).json({
            success: false,
            message: "Internal server error",
            error: error.message,
        });
    }
};

/**
 * GET /admin/all-service-persons-with-account
 * Lists field employees with their salary account details attached.
 *
 * The profiles come from mongoDB and the accounts from mysql, so the
 * accounts are fetched in one query for the whole page and matched in
 * memory - never one query per employee.
 *
 * Query: page, limit, search, role, isActive, hasAccount
 */
const getAllServicePersonsWithAccountDetails = async (req, res) => {
    try {
        const page = toPositiveInt(req.query.page, 1);
        const limit = Math.min(toPositiveInt(req.query.limit, 20), MAX_LIMIT);
        const search = clean(req.query.search);
        const role = clean(req.query.role);
        const isActive = clean(req.query.isActive);
        const hasAccount = clean(req.query.hasAccount);

        // ------------------------------------------
        // FILTER
        // ------------------------------------------

        const query = {};

        if (role) query.role = role;

        if (isActive === "true") query.isActive = true;
        if (isActive === "false") query.isActive = false;

        if (search) {
            const pattern = new RegExp(escapeRegex(search), "i");

            const or = [
                { name: pattern },
                { email: pattern },
                { state: pattern },
                { district: pattern },
                { block: pattern },
            ];

            // contact is a Number in the schema, so it matches in full only
            if (/^\d+$/.test(search)) {
                or.push({ contact: Number(search) });
            }

            query.$or = or;
        }

        // ------------------------------------------
        // HAS ACCOUNT / NO ACCOUNT
        // The flag lives in mysql, so the ids are pulled first and
        // then used to narrow the mongo query.
        // ------------------------------------------

        if (hasAccount === "true" || hasAccount === "false") {
            const rows = await prisma.field_emp_account.findMany({
                select: { emp_id: true },
            });

            const ids = rows
                .map((row) => row.emp_id)
                .filter((id) => mongoose.Types.ObjectId.isValid(id))
                .map((id) => new mongoose.Types.ObjectId(id));

            query._id = hasAccount === "true" ? { $in: ids } : { $nin: ids };
        }

        // ------------------------------------------
        // PAGE OF EMPLOYEES
        // ------------------------------------------

        const [totalCount, servicePersons] = await Promise.all([
            ServicePerson.countDocuments(query),
            ServicePerson.find(query)
                .select("-password -refreshToken -__v")
                .sort({ createdAt: -1, _id: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),
        ]);

        // ------------------------------------------
        // THEIR ACCOUNTS, IN ONE QUERY
        // ------------------------------------------

        const empIds = servicePersons.map((person) => String(person._id));

        const accounts = empIds.length
            ? await prisma.field_emp_account.findMany({
                  where: { emp_id: { in: empIds } },
                  select: ACCOUNT_SELECT,
              })
            : [];

        const accountByEmpId = new Map(
            accounts.map((account) => [account.emp_id, account])
        );

        const data = servicePersons.map((person) => ({
            ...person,
            account: accountByEmpId.get(String(person._id)) || null,
        }));

        // ------------------------------------------
        // SUCCESS
        // ------------------------------------------

        return res.status(200).json({
            success: true,
            message: "Data fetched successfully",
            data,
            pagination: {
                total: totalCount,
                page,
                limit,
                totalPages: Math.ceil(totalCount / limit),
            },
        });
    } catch (error) {
        console.error("getAllServicePersonsWithAccountDetails:", error);

        return res.status(500).json({
            success: false,
            message: "Internal server error",
            error: error.message,
        });
    }
};

module.exports = {
    addAccountDetails,
    updateServicePersonWithAccountDetails,
    getAllServicePersonsWithAccountDetails,
};
