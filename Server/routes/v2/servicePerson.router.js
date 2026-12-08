const express = require("express");
const router = express.Router();

const {
    getAllServicePersonsWithAccountDetails
} = require("../../controllers/v2/servicePerson.controller");

router.get("/all-service-persons", getAllServicePersonsWithAccountDetails);

module.exports = router;
