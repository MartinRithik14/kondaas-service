import { withDatabase } from '../utils/config.js';
import { getZohoAccessToken } from '../utils/zohoAuth.js'; 
import { uploadToZohoWorkDrive, getOrCreateLeadsSEFolder } from '../utils/uploadToZohoWorkDrive.js';
import admin from 'firebase-admin';
import path from 'path';
import fs from 'fs';

const MONGODB_URI = process.env.MONGODB_URI;

const toPreviewUrl = (url, fileId) => {
  if (!url && fileId) return `https://workdrive.zoho.in/file/${fileId}`;
  if (typeof url === "string" && url.includes("/api/v1/download/")) {
    const extractedId = url.split("/download/")[1];
    return `https://workdrive.zoho.in/file/${extractedId}`;
  }
  return url || "";
};

const formatZohoUrl = (url) => {
  if (!url) return "";
  return String(url).trim();
};

export const addOrder = async (c) => {
  try {
    const body = await c.req.json();

    // 🔍 Extract identifying info for the Zoho entry
    const mobile = body.mobileNumber || body.mobile || body.Mobile;
    const customerName = body.customerName || body.firstName || body.First_Name;

    // 🛑 Strict Business Rule: Mobile Number is mandatory for Zoho Leads
    if (!mobile) {
      return c.json({ error: "Validation Error: Mobile number field is required to register a lead." }, 400);
    }

    return await withDatabase(MONGODB_URI, async (db) => {
      // 🔐 Grab active authorization credentials dynamically
      const zohoToken = await getZohoAccessToken(db);

      // 🏷️ Compute mandatory fallback fields
      const computedLastName = body.lastName || body.Last_Name || body.firstName || body.First_Name || customerName || "Unknown Lead";

      // 📦 Pure Dynamic Payload Builder
      const zohoPayload = {
        data: [
          {
            ...body,
            Last_Name: computedLastName,
            Mobile: String(mobile)
          }
        ]
      };

      console.log(`📡 Forwarding pure dynamic payload to Zoho CRM for customer: ${customerName || 'New Lead'}`);

      const zohoResponse = await fetch("https://www.zohoapis.in/crm/v8/Leads", {
        method: "POST",
        headers: {
          "Authorization": `Zoho-oauthtoken ${zohoToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(zohoPayload)
      });

      if (!zohoResponse.ok) {
        const errDetails = await zohoResponse.text();
        console.error("❌ Zoho Insertion Blocked:", errDetails);
        return c.json({ error: "Failed to create lead inside Zoho CRM module.", details: errDetails }, 500);
      }

      const zohoResult = await zohoResponse.json();
      const statusBlock = zohoResult.data?.[0];

      if (statusBlock?.status !== "success") {
        return c.json({ error: "High level payload error rejected by Zoho.", details: statusBlock }, 400);
      }

      const zohoLeadId = statusBlock.details.id;
      console.log(`✅ Record successfully provisioned. Zoho Lead ID: ${zohoLeadId}`);

      return c.json({
        success: true,
        message: "Order successfully added and synced with Zoho.",
        id: zohoLeadId
      }, 201);
    });
  } catch (err) {
    console.error("❌ AddOrder Error Exception:", err.message);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const rejectOrder = async (c) => {
  try {
    const body = await c.req.json();
    const {
      deal_id,
      dealId,
      customerMobile,
      surveyorNumber,
      comment,
      receivedAt,
      name,
    } = body;

    const targetDealId = deal_id || dealId;

    if (!comment) {
      return c.json({ error: "Rejection reason (comment) is required" }, 400);
    }

    return await withDatabase(MONGODB_URI, async (db) => {
      // 1. Fetch current deal record to capture assignedBy, assignedAt, and correct deal_id
      const dealFilter = targetDealId
        ? { deal_id: String(targetDealId) }
        : { mobile: customerMobile };

      const existingDeal = await db.collection("deals").findOne(dealFilter);

      const resolvedDealId = existingDeal?.deal_id || (targetDealId ? String(targetDealId) : null);
      const assignedBy = existingDeal?.CreatedBy || null;
      const assignedAt = existingDeal?.assignedAt || null;

      // 2. Safe local insert in surveyor_reject with complete audit snapshot
      const rejectedTimestamp = receivedAt ? new Date(Number(receivedAt)).toISOString() : new Date().toISOString();

      const adminRejectPayload = {
        deal_id: resolvedDealId,
        name: name || existingDeal?.deal_name || null,
        surveyorNumber: surveyorNumber || existingDeal?.assignedTo || "N/A",
        customerMobile: customerMobile || existingDeal?.mobile || null,
        comment: comment,
        assignedBy: assignedBy,
        assignedAt: assignedAt,
        rejectedAt: rejectedTimestamp, // Explicit rejection timestamp
        time: rejectedTimestamp,       // Kept for backward compatibility
        createdAt: new Date()
      };

      const rejectResult = await db.collection("surveyor_reject").insertOne(adminRejectPayload);
      const rejectionMongoId = rejectResult.insertedId;
      console.log(`✅ Rejection tracked in surveyor_reject (ID: ${rejectionMongoId}) for deal: ${resolvedDealId}`);

      // 3. Update the deal record: push rejection ID, set status to rejected, and remove assignment fields
      const dealUpdateResult = await db.collection("deals").updateOne(
        dealFilter,
        {
          $push: { rejections: rejectionMongoId },
          $set: {
            siteSurveyStatus: "Rejected",
            updatedAt: new Date()
          },
          $unset: {
            assignedTo: "",
            assignedAt: "",
            CreatedBy: ""
          }
        }
      );

      console.log(`🔄 Deal updated to status: rejected, assignment cleared. Matched: ${dealUpdateResult.matchedCount}, Modified: ${dealUpdateResult.modifiedCount}`);


      let zohoSyncWarning = null;
      if (resolvedDealId) {
        try {
          const zohoToken = await getZohoAccessToken(db);

          const zohoPayload = {
            data: [
              {
                id: String(resolvedDealId),
                Site_Survey_Status: "Rejected"
              }
            ]
          };

          const zohoResponse = await fetch(`https://www.zohoapis.in/crm/v8/Deals/${resolvedDealId}`, {
            method: "PUT",
            headers: {
              "Authorization": `Zoho-oauthtoken ${zohoToken}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify(zohoPayload)
          });

          if (!zohoResponse.ok) {
            const errTxt = await zohoResponse.text();
            console.error("⚠️ Failed to push Rejected status to Zoho:", errTxt);
            zohoSyncWarning = "Rejection recorded locally, but Zoho CRM status update failed. Zoho may show a stale status until this is retried.";
          } else {
            console.log(`📡 Zoho CRM Site_Survey_Status set to "Rejected" for deal: ${resolvedDealId}`);
          }
        } catch (zohoErr) {
          console.error("⚠️ Non-blocking: Zoho status sync threw an exception:", zohoErr.message);
          zohoSyncWarning = "Rejection recorded locally, but Zoho CRM status update failed. Zoho may show a stale status until this is retried.";
        }
      } else {
        console.warn("⚠️ No resolvedDealId — skipped pushing Rejected status to Zoho.");
      }

      // 4. Look up active Administrator accounts to fetch their FCM tokens
      try {
        const admins = await db.collection("userDetails").find({
          "UserInfo.role": "admin"
        }).toArray();

        let adminTokens = [];

        admins.forEach((adminUser) => {
          const devices = adminUser.PlatformInfo?.devices;
          if (devices && Array.isArray(devices)) {
            devices.forEach((device) => {
              if (device.fcmToken) {
                adminTokens.push(device.fcmToken);
              }
            });
          }
        });

        // 5. Send standard push notification
        if (adminTokens.length > 0) {
          const message = {
            notification: {
              title: "Job Rejected by Surveyor! ⚠️",
              body: `Surveyor ${surveyorNumber || 'N/A'} rejected ${name || existingDeal?.deal_name || 'Customer'}. Reason: ${comment}`,
            },
            android: {
              priority: "high",
              notification: {
                channelId: "weekly_summary_channel_v1",
                sound: "default",
              }
            },
            apns: {
              payload: {
                aps: {
                  sound: "default"
                }
              }
            },
            data: {
              click_action: "FLUTTER_NOTIFICATION_CLICK",
              type: "REJECTION",
              deal_id: String(resolvedDealId || ""),
              surveyorNumber: String(surveyorNumber || "")
            },
            tokens: adminTokens,
          };

          const response = await admin.messaging().sendEachForMulticast(message);
          console.log(`🚀 Rejection alert pushed to Admin devices. Success count: ${response.successCount}`);
        } else {
          console.log(`⚠️ Rejection recorded, but no active Admin FCM tokens found.`);
        }
      } catch (pushErr) {
        console.error("⚠️ Non-blocking warning: Failed to send Admin notification:", pushErr.message);
      }

      return c.json({
        success: true,
        message: "Order rejection cataloged, deal reset, and Admin notified.",
        rejectionId: rejectionMongoId,
        ...(zohoSyncWarning ? { warning: zohoSyncWarning } : {})
      });
    });
  } catch (err) {
    console.error("❌ RejectOrder Exception Error:", err.message);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const completeOrder = async (c) => {
  try {
    const body = await c.req.json();
    const {
      deal_id,

      customerMobile,
      surveyorNumber,
      receivedAt,
      name,
      address
    } = body;

    const targetDealId = deal_id;

    return await withDatabase(MONGODB_URI, async (db) => {
      // 1. Fetch current deal record to capture assignedBy, assignedAt, assignedTo, and correct deal_id
      const dealFilter = targetDealId
        ? { deal_id: String(targetDealId) }
        : { mobile: customerMobile };

      const existingDeal = await db.collection("deals").findOne(dealFilter);

      const resolvedDealId = existingDeal?.deal_id || (targetDealId ? String(targetDealId) : null);
      const assignedTo = surveyorNumber || existingDeal?.assignedTo || "N/A";
      const assignedBy = existingDeal?.CreatedBy || null;
      const assignedAt = existingDeal?.assignedAt || null;

      const completedTimestamp = receivedAt
        ? new Date(Number(receivedAt)).toISOString()
        : new Date().toISOString();

      // 2. Insert audit snapshot into surveyor_complete collection
      const adminCompletePayload = {
        deal_id: resolvedDealId,
        surveyorNumber: assignedTo,
        customerMobile: customerMobile || existingDeal?.mobile || null,
        name: name || existingDeal?.deal_name || null,
        address: address || existingDeal?.street || null,
        assignedTo: assignedTo,
        assignedBy: assignedBy,
        assignedAt: assignedAt,
        completedAt: completedTimestamp,
        time: completedTimestamp, // Kept for backwards compatibility
        createdAt: new Date()
      };

      const completeResult = await db.collection("surveyor_complete").insertOne(adminCompletePayload);
      const completionMongoId = completeResult.insertedId;
      console.log(`✅ Completion tracked in surveyor_complete (ID: ${completionMongoId}) for deal: ${resolvedDealId}`);

      // 3. Update the deal record to mark as completed
      const dealUpdateResult = await db.collection("deals").updateOne(
        dealFilter,
        {
          $set: {
            siteSurveyStatus: "Completed",
            completedAt: completedTimestamp,
            completedId: completionMongoId,
            updatedAt: new Date()
          }
        }
      );

      console.log(`🎯 Deal updated to status: Completed. Matched: ${dealUpdateResult.matchedCount}, Modified: ${dealUpdateResult.modifiedCount}`);

      return c.json({
        success: true,
        message: "Order completion cataloged locally and deal marked as completed.",
        completedId: completionMongoId
      });
    });
  } catch (err) {
    console.error("❌ Completion Exception Error:", err.message);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const getAdminRejections = async (c) => {
  try {
    return await withDatabase(MONGODB_URI, async (db) => {
      const rejections = await db.collection("surveyor_reject").find({}).sort({ time: -1 }).toArray();
      return c.json({ success: true, count: rejections.length, data: rejections }, 200);
    });
  } catch (err) {
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const getAdminCompletions = async (c) => {
  try {
    return await withDatabase(MONGODB_URI, async (db) => {
      const completions = await db.collection("surveyor_complete").find({}).sort({ time: -1 }).toArray();
      return c.json({ success: true, count: completions.length, data: completions }, 200);
    });
  } catch (err) {
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const updateSurveyStatus = async (c) => {
  try {
    const body = await c.req.json();
    const { id, status } = body;

    // 1. Parameter Validation
    if (!id || !status) {
      return c.json({ error: "Validation Error: Missing required fields 'id' or 'status'." }, 400);
    }

    // Standardize input string for robust comparison matching
    const normalizedStatus = status.toLowerCase().trim().replace(/[\s_]+/g, '-');

    // 2. Exact Mapping to Zoho's case-sensitive dropdown configurations
    let zohoValue = null;
    let localCleanedStatus = null;

    if (normalizedStatus === "scheduled") {
      zohoValue = "Scheduled";
      localCleanedStatus = "Scheduled";
    } else if (normalizedStatus === "rejected") {
      zohoValue = "Rejected";
      localCleanedStatus = "Rejected";
    } else if (normalizedStatus === "completed") {
      zohoValue = "Completed";
      localCleanedStatus = "Completed";
    } else if (normalizedStatus === "accepted") {
      zohoValue = "Accepted";
      localCleanedStatus = "Accepted";
    } else if (normalizedStatus === "inprogress" || normalizedStatus === "in-progress") {
      zohoValue = "In-Progress";
      localCleanedStatus = "In-Progress"; // 🎯 Stripped down version for your frontend filter schema matrix
    }

    // Fallback if the requested value doesn't match your system options
    if (!zohoValue) {
      return c.json({
        error: `Validation Error: '${status}' is not recognized. Must be one of: scheduled, rejected, completed, accepted, inprogress`
      }, 400);
    }

    return await withDatabase(MONGODB_URI, async (db) => {
      // 🔐 Grab active authorization credentials dynamically out of your RAM/Atlas cache
      const zohoToken = await getZohoAccessToken(db);

      // 3. Build the precise Zoho payload using the perfectly formatted zohoValue
      const zohoPayload = {
        data: [
          {
            id: String(id),
            Site_Survey_Status: zohoValue
          }
        ]
      };

      console.log(`📡 Transmitting Targeted Dropdown Update to Zoho CRM Deals for record ID: ${id} -> Value: ${zohoValue}...`);

      // 4. Update Remote Zoho CRM
      const response = await fetch(`https://www.zohoapis.in/crm/v8/Deals/${id}`, {
        method: "PUT",
        headers: {
          "Authorization": `Zoho-oauthtoken ${zohoToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(zohoPayload)
      });

      if (!response.ok) {
        const errTxt = await response.text();
        console.error("❌ Zoho Dropdown Update execution failed:", errTxt);
        return c.json({ error: "Failed to update record state on Zoho.", details: errTxt }, 500);
      }

      const result = await response.json();
      console.log("✅ Zoho Server Response Status Payload:", JSON.stringify(result));

      // 5. 🔄 UNIFIED STEP: Sync straight to local MongoDB "deals" collection in the same loop
      console.log(`🔄 Syncing local status for Deal [${id}] to matching state: ${localCleanedStatus}`);

      const localResult = await db.collection("deals").updateOne(
        { deal_id: String(id) }, // Targets your primary deal ID cross reference string
        {
          $set: {
            siteSurveyStatus: localCleanedStatus,
            updatedAt: new Date().toISOString()
          }
        }
      );

      if (localResult.matchedCount === 0) {
        console.warn(`⚠️ Remote Zoho target updated, but no matching local record tracked for Deal ID: ${id}`);
      } else {
        console.log(`✅ Successfully shifted status locally for Deal [${id}] to pipeline flag: ${localCleanedStatus}`);
      }

      return c.json({
        success: true,
        message: `Site Survey Status successfully transitioned to '${zohoValue}' inside both Zoho and local database tracking.`,
        id: id,
        currentLocalStatus: localCleanedStatus
      });
    });

  } catch (err) {
    console.error("❌ Dropdown Update Exception Error:", err.message);
    return c.json({ error: "Internal server error" }, 500);
  }
};

const TASK_FIELDS = [
  "revisitStatus",
  "ebWorkStatus",
  "documentCollectionStatus",
  "advancePaymentCollectionStatus",
];
const VALID_STATUSES = ["Pending", "Completed"];

export const updateDealFollowUp = async (c) => {
  try {
    const body = await c.req.json();
    const { deal_id, followUpNumber, dealDone } = body;

    if (!deal_id) {
      return c.json({ error: "deal_id is required" }, 400);
    }

    return await withDatabase(MONGODB_URI, async (db) => {
      const dealsCol = db.collection("deals");
      const existingDeal = await dealsCol.findOne({ deal_id: String(deal_id) });

      if (!existingDeal) {
        return c.json({ error: "Deal not found" }, 404);
      }

      const updateFields = { updatedAt: new Date() };

      // 1. Assign or Reassign Follow-Up Number
      if (followUpNumber) {
        let cleanNumber = String(followUpNumber).replace(/\D/g, "");
        if (cleanNumber.length === 12 && cleanNumber.startsWith("91")) {
          cleanNumber = cleanNumber.substring(2);
        }
        if (cleanNumber.length !== 10) {
          return c.json({ error: "Invalid followUpNumber" }, 400);
        }

        updateFields.followUpAssignedTo = cleanNumber;
        updateFields.followUpAssignedAt = new Date().toISOString();

        // Initialize any missing task fields to "Pending" (safe for reassignment)
        for (const field of TASK_FIELDS) {
          if (!existingDeal[field]) {
            updateFields[field] = "Pending";
          }
        }

        if (existingDeal.dealDone === undefined) {
          updateFields.dealDone = false;
        }
      }

      // 2. Apply any task statuses sent in this request (overrides "Pending" on first hit)
      for (const field of TASK_FIELDS) {
        if (body[field] !== undefined) {
          if (!VALID_STATUSES.includes(body[field])) {
            return c.json(
              { error: `Invalid value for ${field}. Use "Pending" or "Completed"` },
              400
            );
          }
          updateFields[field] = body[field];
        }
      }

      // 3. Mark Deal Completely Done (optional)
      if (typeof dealDone === "boolean") {
        updateFields.dealDone = dealDone;
        if (dealDone) {
          updateFields.dealDoneAt = new Date().toISOString();
        }
      }

      if (Object.keys(updateFields).length === 1) {
        return c.json({ error: "No valid fields provided to update" }, 400);
      }

      await dealsCol.updateOne(
        { deal_id: String(deal_id) },
        { $set: updateFields }
      );

      return c.json(
        {
          success: true,
          message: "Deal follow-up updated successfully",
          updatedFields: updateFields,
        },
        200
      );
    });
  } catch (err) {
    console.error("❌ updateDealFollowUp Error:", err.message);
    return c.json({ error: "Internal server error" }, 500);
  }
};

const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  export const getOrders = async (c) => {
    try {
      const query = c.req.query();
      const dealName = (query.deal_name || "").trim();

      // Fixed pagination limit (always 20 cards per page)
      const parsedPage = parseInt(query.page || "1", 10);
      const page = Math.max(1, Number.isNaN(parsedPage) ? 1 : parsedPage);
      const limit = 20;
      const skip = (page - 1) * limit;

      // Optional case-insensitive regex filter on deal_name
      const filter = {};
      if (dealName) {
        filter.deal_name = { $regex: escapeRegex(dealName), $options: "i" };
      }

      // Fetch only fields used in the response mapping
      const projection = {
        _id: 1,
        id: 1,
        deal_id: 1,
        deal_name: 1,
        name: 1,
        Contact_Name: 1,
        Mobile: 1,
        mobile: 1,
        Contact_Number: 1,
        WhatsApp_Number: 1,
        whatsappNo: 1,
        Email: 1,
        email: 1,
        city: 1,
        City: 1,
        street: 1,
        address: 1,
        Address_Coordinates_Latitude: 1,
        Latitude: 1,
        latitude: 1,
        Address_Coordinates_Longitude: 1,
        Longitude: 1,
        longitude: 1,
        Description: 1,
        comment: 1,
        Site_Survey_Status: 1,
        siteSurveyStatus: 1,
        Created_Time: 1,
        date: 1,
        createdAt: 1
      };

      return await withDatabase(MONGODB_URI, async (db) => {
        const dealsCollection = db.collection("deals");

        // Run paginated query (sorted by built-in _id index) and total count concurrently
        const [deals, totalOrders] = await Promise.all([
          dealsCollection
            .find(filter, { projection })
            .sort({ _id: -1 }) // Newest inserted deals first, deterministic order
            .skip(skip)
            .limit(limit)
            .toArray(),
          dealsCollection.countDocuments(filter)
        ]);

        // Standardize the shape so mobile clients get a clean, consistent response
        const orders = deals.map((deal) => {
          const rawStatus = deal.Site_Survey_Status || deal.siteSurveyStatus || "";
          const cleanedSurveyStatus = rawStatus.toLowerCase().replace("-", "").trim();

          return {
            id: deal._id ? deal._id.toString() : deal.id,
            deal_id: deal.deal_id || deal.id || null,
            name: deal.deal_name || deal.name || (deal.Contact_Name ? deal.Contact_Name.name : "Unknown Customer"),
            mobile: deal.Mobile || deal.mobile || deal.Contact_Number || null,
            whatsappNo: deal.WhatsApp_Number || deal.whatsappNo || null,
            email: deal.Email || deal.email || null,

            city: deal.city || deal.City || null,
            address: deal.street || deal.address || null,
            latitude: deal.Address_Coordinates_Latitude || deal.Latitude || deal.latitude || null,
            longitude: deal.Address_Coordinates_Longitude || deal.Longitude || deal.longitude || null,

            comment: deal.Description || deal.comment || "",

            siteSurveyStatus: cleanedSurveyStatus || "accepted",

            date: deal.Created_Time || deal.date || deal.createdAt || null
          };
        });

        const totalPages = Math.ceil(totalOrders / limit);
        const hasMore = page < totalPages;

        console.log(
          `📡 Orders fetch${dealName ? ` [deal_name="${dealName}"]` : ""} - Page ${page}/${totalPages || 1} loaded. Sent ${orders.length} records (Total: ${totalOrders}).`
        );

        return c.json(
          {
            success: true,
            orders,
            pagination: {
              total: totalOrders,
              page,
              limit,
              totalPages,
              hasMore // Tells React Native's onEndReached whether to fetch next page
            }
          },
          200
        );
      });
    } catch (err) {
      console.error("❌ GetOrders (DB Fetch) Error Exception:", err.message);
      return c.json({ error: "Internal server error" }, 500);
    }
  };

export const deleteOrder = async (c) => {
  try {
    const body = await c.req.json();

    // 🛑 Strict Business Rule: Explicit Zoho 'id' string is mandatory to target the precise deal
    if (!body.id) {
      return c.json({ error: "Validation Error: A specific Zoho 'id' field is required to delete an order." }, 400);
    }

    const targetZohoId = body.id;

    return await withDatabase(MONGODB_URI, async (db) => {
      // 🔐 Grab active authorization credentials dynamically
      const zohoToken = await getZohoAccessToken(db);

      console.log(`🗑️ Initializing targeted erasure from Zoho CRM for Deal ID: ${targetZohoId}`);

      // 1. Send the HTTP DELETE request straight to Zoho's explicit DEALS endpoint
      const response = await fetch(`https://www.zohoapis.in/crm/v8/Deals/${targetZohoId}`, {
        method: "DELETE",
        headers: {
          "Authorization": `Zoho-oauthtoken ${zohoToken}`
        }
      });

      if (!response.ok) {
        const errDetails = await response.text();
        console.error("❌ Zoho Deletion Blocked:", errDetails);
        return c.json({ error: "Zoho CRM deletion operation failed.", details: errDetails }, 500);
      }

      console.log(`✅ Successfully deleted deal with ID: ${targetZohoId} from Zoho CRM.`);

      // 2. 🧹 LOCAL CLEANUP: Also remove the assignment tracking record from your local MongoDB
      const dbCleanup = await db.collection("deals").deleteOne({ deal_id: targetZohoId });

      if (dbCleanup.deletedCount > 0) {
        console.log(`🧹 Local DB Cleanup: Removed deal ${targetZohoId} from local 'deals' collection.`);
      } else {
        console.log(`ℹ️ Local DB Cleanup: No local assignment document found for deal ${targetZohoId}.`);
      }

      return c.json({
        success: true,
        message: "Deal record deleted successfully from Zoho CRM and local tracking.",
        id: targetZohoId
      }, 200);
    });
  } catch (err) {
    console.error("❌ DeleteOrder Error Exception:", err.message);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const handleZohoDealWebhook = async (c) => {
  try {
    let payload = {};

    // 1. Grab any URL query string parameters (e.g., ?deal_id=123)
    const queryParams = c.req.query();
    if (Object.keys(queryParams).length > 0) {
      payload = { ...payload, ...queryParams };
    }

    // 2. Read the raw text body to handle direct streams safely
    const rawText = await c.req.text();

    if (rawText && rawText.trim().length > 0) {
      try {
        // Check if it's a pure JSON string
        const parsedJson = JSON.parse(rawText);
        payload = { ...payload, ...parsedJson };
      } catch {
        // If it's a form-encoded string (key1=val1&key2=val2)
        const searchParams = new URLSearchParams(rawText);
        const formObj = Object.fromEntries(searchParams.entries());
        payload = { ...payload, ...formObj };
      }
    }

    // Execute database operations safely using your wrapper
    return await withDatabase(MONGODB_URI, async (db) => {

      // 1. Query for all users whose role is admin
      const admins = await db.collection("userDetails")
        .find({ "UserInfo.role": "admin" })
        .toArray();

      console.log(`🔍 DB Check: Found ${admins.length} matching admin documents.`);

      // 2. Safely collect all active fcmTokens into a clean array
      let fcmTokens = [];
      admins.forEach((adminUser, idx) => {
        console.log(`👤 Processing Admin [${idx}]: Phone: ${adminUser.UserInfo?.phoneNo || "N/A"}`);

        const devices = adminUser.PlatformInfo?.devices;
        if (devices && Array.isArray(devices)) {
          console.log(`📱 Found ${devices.length} devices mapped for this admin.`);
          devices.forEach((device, dIdx) => {
            console.log(`   👉 Device [${dIdx}] Token State:`, device.fcmToken ? "Token Available" : "Token is EMPTY/MISSING");
            if (device.fcmToken) {
              fcmTokens.push(device.fcmToken);
            }
          });
        } else {
          console.log(`⚠️ Admin [${idx}] has no active 'PlatformInfo.devices' array structure.`);
        }
      });

      console.log("📊 Total Collected Admin Tokens Array Count:", fcmTokens.length);

      // 3. Fire notifications if any admin devices were tracked down
      if (fcmTokens.length > 0) {
        const message = {
          notification: {
            title: "New Deal Created! 🚀",
            body: `Deal: ${payload.deal_name || "New Opportunity"} is now in ${payload.stage || "Qualification"}.`,
          },
          // 🤖 Force High Priority and Channel Mapping for Android Default Sound
          android: {
            priority: "high",
            notification: {
              channelId: "weekly_summary_channel_v1", // 👈 Tells Android to use your high-importance channel rules
              sound: "default",
            }
          },
          // 🍏 Standard iOS Default Sound Setup
          apns: {
            payload: {
              aps: {
                sound: "default"
              }
            }
          },
          data: {
            deal_id: payload.deal_id || "",
          },
          tokens: fcmTokens,
        };

        const response = await admin.messaging().sendEachForMulticast(message);
        console.log(`✅ Push notifications dispatched successfully to ${response.successCount} admin devices.`);
      } else {
        console.log("⚠️ No active admin FCM tokens found in the database.");
      }

      return c.json({ success: true, message: "Captured and notifications processed" }, 200);
    });

  } catch (err) {
    console.error("❌ Webhook Processing Error Exception:", err.message);
    return c.json({ error: "Failed to process deal webhook pipeline" }, 500);
  }
};


export const assignDealToSurveyor = async (c) => {
  try {
    const body = await c.req.json();

    const {
      id,
      name,
      mobile,
      whatsappNo,
      email,
      city,
      address,
      latitude,
      longitude,
      comment,
      date,
      surveyorNumber: rawSurveyorNumber
    } = body;

    if (!id || !rawSurveyorNumber || !mobile) {
      return c.json({ error: "Missing required fields: id (deal_id), surveyorNumber, or mobile" }, 400);
    }

    // 🧼 CLEAN PHONE NUMBERS (Strips formatting symbols and drops leading country codes)
    let surveyorNumber = String(rawSurveyorNumber).replace(/\D/g, '');
    if (surveyorNumber.length === 12 && surveyorNumber.startsWith('91')) {
      surveyorNumber = surveyorNumber.substring(2);
    }

    let cleanMobile = mobile ? String(mobile).replace(/\D/g, '') : null;
    if (cleanMobile && cleanMobile.length === 12 && cleanMobile.startsWith('91')) {
      cleanMobile = cleanMobile.substring(2);
    }

    let cleanWhatsappNo = whatsappNo ? String(whatsappNo).replace(/\D/g, '') : null;
    if (cleanWhatsappNo && cleanWhatsappNo.length === 12 && cleanWhatsappNo.startsWith('91')) {
      cleanWhatsappNo = cleanWhatsappNo.substring(2);
    }

    return await withDatabase(MONGODB_URI, async (db) => {

      const fullDealPayload = {
        deal_id: id,
        deal_name: name || "New Site Opportunity",
        mobile: cleanMobile,
        whatsappNo: cleanWhatsappNo,
        email: email || null,
        city: city || null,
        address: address || null,
        latitude: latitude || null,
        longitude: longitude || null,
        comment: comment || "",
        siteSurveyStatus: "notassigned",
        date: date || null,
        assignedTo: surveyorNumber,
        assignedAt: new Date().toISOString(),
      };

      await db.collection("deals").updateOne(
        { deal_id: id },
        { $set: fullDealPayload },
        { upsert: true }
      );

      console.log(`🎯 Complete Deal payload for [${id}] successfully mapped to surveyor: ${surveyorNumber}`);

      const surveyorProfile = await db.collection("userDetails").findOne({
        "UserInfo.phoneNo": surveyorNumber,
        "UserInfo.role": "surveyor"
      });

      if (!surveyorProfile) {
        console.log(`⚠️ Assignment saved, but surveyor profile not found for number: ${surveyorNumber}`);
        return c.json({ success: true, message: "Deal assigned locally, but surveyor profile missing." }, 200);
      }

      let surveyorTokens = [];
      const devices = surveyorProfile.PlatformInfo?.devices || [];

      // ⚡ TOKEN OPTIMIZATION: Try to find the active logged-in device session first
      const activeDevice = devices.find(d => d.isLastLoggedIn === true && d.fcmToken);

      if (activeDevice) {
        surveyorTokens.push(activeDevice.fcmToken);
      } else {
        // Fallback: Collect all available tokens as a backup safety net
        devices.forEach((device) => {
          if (device.fcmToken) surveyorTokens.push(device.fcmToken);
        });
      }

      if (surveyorTokens.length > 0) {
        // Fixed the trailing syntax brace typo here from your template layout context
        const structuredBody = `👤 Name : ${name || 'N/A'}\n📍 Address : ${address || 'N/A'}`;

        const message = {
          notification: {
            title: "🔔 New Lead Nearby!",
            body: structuredBody,
          },
          android: {
            priority: "high",
            notification: {
              channelId: "custom_sound_channel_v2",
              sound: "kondaas",
              clickAction: "FLUTTER_NOTIFICATION_CLICK",
            },
            fcmOptions: {
              analyticsLabel: "lead_assignment"
            }
          },
          apns: {
            payload: {
              aps: {
                sound: "kondaas.caf",
                contentAvailable: true,
                alert: {
                  title: "🔔 New Lead Nearby!",
                  body: structuredBody,
                  launchImage: ""
                }
              }
            }
          },
          data: {
            deal_id: String(id),
            click_action: "FLUTTER_NOTIFICATION_CLICK",
            type: "ASSIGNMENT",
            customer_name: name || "",
            customer_mobile: cleanMobile || "",      // Clean parameter mapped to data object
            customer_address: address || "",
            leadId: String(id),
            customerMobile: cleanMobile || "",      // Clean parameter mapped to data object
            customerName: name || "",
            address: address || "",
          },
          tokens: surveyorTokens,
        };

        const response = await admin.messaging().sendEachForMulticast(message);
        console.log(`🚀 Notification sent to surveyor (${surveyorNumber}). Success count: ${response.successCount}`);
      } else {
        console.log(`⚠️ Surveyor found, but no active FCM tokens registered for phone: ${surveyorNumber}`);
      }

      return c.json({ success: true, message: "Deal successfully assigned and surveyor notified with clean parameters." }, 200);
    });

  } catch (err) {
    console.error("❌ Assignment Endpoint Error:", err.message);
    return c.json({ error: "Internal server error during assignment pipeline" }, 500);
  }
};

export const zohoWorkflowAssignment = async (c) => {
  try {
    const urlQueries = c.req.query() || {};
    let rawText = "";

    try {
      rawText = await c.req.text();
    } catch (e) { }

    let bodyParams = {};
    if (rawText && rawText.trim().length > 0) {
      try {
        bodyParams = Object.fromEntries(new URLSearchParams(rawText.trim()));
      } catch (e) { }
    }

    const payload = { ...bodyParams, ...urlQueries };

    const id = payload.deal_id || payload.id;
    const name = payload.deal_name || payload.name;
    const email = payload.Email || payload.customer_email || null;
    const city = payload.city || null;
    const state = payload.state || null;
    const street = payload.Street || null;
    const latitude = payload.latitude || null;
    const longitude = payload.longitude || null;
    const referred_by = payload.referred_by || null;
    const Site_Survey_Req_Date_Time = payload.Site_Survey_Req_Date_Time || null;
    const comment = payload.comment || "Assigned via Zoho CRM Automated Field Update";
    const Service_Agent_Name = payload.Service_Agent_Name || null;
    const home_location = payload.home_location || null;
    const office_location = payload.office_location || null;

    // ⚡ SMART PARSING WORKAROUND FOR COMBINED ZOHO FIELD:
    let CreatedBy = null;
    let District = null;
    let SubDistrict = null;
    let GoogleLocation = null;
    let leadSource = null;
    let postalCode = null;
    let country = null;
    let No_of_Panels = null;
    let roofType = null;

    const rawCreatedBy = payload.Created_By || null;

    if (rawCreatedBy) {
      if (rawCreatedBy.includes('&')) {
        // Prepend 'CreatedBy=' so standard URLSearchParams can parse all sub-parameters seamlessly
        const parsedParams = new URLSearchParams(`CreatedBy=${rawCreatedBy.trim()}`);

        CreatedBy = parsedParams.get('CreatedBy')?.trim() || null;
        No_of_Panels = parsedParams.get('No_of_Panels')?.trim() || null;
        roofType = parsedParams.get('Roof_Type')?.trim() || null;
        District = parsedParams.get('District')?.trim() || null;
        SubDistrict = parsedParams.get('Sub_District')?.trim() || null;
        GoogleLocation = parsedParams.get('Google_Location')?.trim() || null;
        postalCode = parsedParams.get('postal_code')?.trim() || null;
        country = parsedParams.get('country')?.trim() || null;
        leadSource = parsedParams.get('lead_Source')?.trim() || parsedParams.get('leadSource')?.trim() || null;
      } else {
        // Fallback case if Zoho sends un-bundled standard text
        CreatedBy = rawCreatedBy.trim();
        District = payload.District?.trim() || null;
        SubDistrict = payload.Sub_District?.trim() || null;
        GoogleLocation = payload.Google_Location?.trim() || null;
        postalCode = payload.postal_code?.trim() || null;
        country = payload.country?.trim() || null;
        leadSource = payload.lead_Source?.trim() || payload.leadSource?.trim() || null;
      }
    } else {
      // Direct payload fallback if Created_By is missing entirely
      leadSource = payload.lead_Source?.trim() || payload.leadSource?.trim() || null;
    }

    const productType = payload.Product_Type || null;
    const orderType = payload.Order_Type || null;
    const projectType = payload.Project_Type || null;
    const projectModel = payload.Project_Model || null;
    const inverterConnectionType = payload.Inverter_Connection_Type || null;
    const inverterCapacity = payload.Inverter_Capacity || null;
    const solarPanel_Model = payload.Solar_Panel_Model || null;
    const solarPanelBrand = payload.Solar_Panel_Brand || null;

    const siteEngineerContact = payload.site_engineer_contact || payload.Site_Engineer_Contact;

    if (!id || !siteEngineerContact) {
      return c.json({ error: "Missing required fields: id or site_engineer_contact from Zoho payload" }, 400);
    }

    // 🧼 Clean and strip phone formatting symbols from surveyor/engineer contact
    let surveyorNumber = String(siteEngineerContact).replace(/\D/g, '');
    if (surveyorNumber.length === 12 && surveyorNumber.startsWith('91')) {
      surveyorNumber = surveyorNumber.substring(2);
    }

    // 🧼 CLEAN CUSTOMER PHONE NUMBERS BEFORE DB STORAGE AND FCM DELIVERY
    let cleanMobile = payload.mobile ? String(payload.mobile).replace(/\D/g, '') : null;
    if (cleanMobile && cleanMobile.length === 12 && cleanMobile.startsWith('91')) {
      cleanMobile = cleanMobile.substring(2);
    }

    let cleanWhatsappNo = payload.whatsappNo || payload.customer_whatsapp || null;
    if (cleanWhatsappNo) {
      cleanWhatsappNo = String(cleanWhatsappNo).replace(/\D/g, '');
      if (cleanWhatsappNo.length === 12 && cleanWhatsappNo.startsWith('91')) {
        cleanWhatsappNo = cleanWhatsappNo.substring(2);
      }
    }

    return await withDatabase(MONGODB_URI, async (db) => {

      const fullDealPayload = {
        deal_id: id,
        deal_name: name || "New Site Opportunity",
        mobile: cleanMobile,
        whatsappNo: cleanWhatsappNo,
        email: email,
        city: city,
        street: street,
        latitude: latitude,
        longitude: longitude,
        comment: comment,
        referred_by: referred_by,
        Site_Survey_Req_Date_Time: Site_Survey_Req_Date_Time,
        siteSurveyStatus: "Not-Assigned", // ⚡ Assignment alone isn't acceptance — stays Not-Assigned until surveyor accepts via updateSurveyStatus
        assignedTo: surveyorNumber,
        assignedAt: new Date().toISOString(),
        updatedAt: new Date(),
        leadSource: leadSource,
        state: state,
        postalCode: postalCode,
        country: country,
        CreatedBy: CreatedBy,
        District: District,
        ServiceAgentName: Service_Agent_Name,
        SubDistrict: SubDistrict,
        GoogleLocation: GoogleLocation,
        home_location: home_location,
        office_location: office_location,

        productType: productType,
        orderType: orderType,
        projectType: projectType,
        projectModel: projectModel,
        inverterConnectionType: inverterConnectionType,
        inverterCapacity: inverterCapacity,
        solarPanelModel: solarPanel_Model,
        solarPanelBrand: solarPanelBrand,
        noOfPanels: No_of_Panels,
        roofType: roofType,
      };

      await db.collection("deals").updateOne(
        { deal_id: id },
        {
          $set: fullDealPayload,
          $setOnInsert: {
            createdAt: new Date(),
            rejections: []
          }
        },
        { upsert: true }
      );

      console.log(`🎯 Zoho Assignment Sync -> Deal: ${id} mapped to Surveyor: ${surveyorNumber}`);

      const surveyorProfile = await db.collection("userDetails").findOne({
        "UserInfo.phoneNo": surveyorNumber,
        "UserInfo.role": "surveyor"
      });

      if (!surveyorProfile) {
        console.log(`⚠️ Surveyor profile missing from database for number: ${surveyorNumber}`);
        return c.json({ success: true, message: "Deal assignment locally, but surveyor profile missing." }, 200);
      }

      let surveyorTokens = [];
      const devices = surveyorProfile.PlatformInfo?.devices || [];

      // ⚡ TOKEN OPTIMIZATION: Isolate the single active device layout session
      const activeDevice = devices.find(d => d.isLastLoggedIn === true && d.fcmToken);

      if (activeDevice) {
        surveyorTokens.push(activeDevice.fcmToken);
      } else {
        // Fallback safety net
        devices.forEach((device) => {
          if (device.fcmToken) surveyorTokens.push(device.fcmToken);
        });
      }

      if (surveyorTokens.length > 0) {
        const structuredBody = `👤 Name : ${name || 'N/A'}\n📍 Address : ${street || 'N/A'}`;

        const message = {
          notification: {
            title: "🔔 New Lead Nearby!",
            body: structuredBody,
          },
          android: {
            priority: "high",
            notification: {
              channelId: "custom_sound_channel_v2",
              sound: "kondaas",
              clickAction: "FLUTTER_NOTIFICATION_CLICK",
            },
            fcmOptions: {
              analyticsLabel: "lead_assignment"
            }
          },
          apns: {
            payload: {
              aps: {
                sound: "kondaas.caf",
                contentAvailable: true,
                alert: {
                  title: "🔔 New Lead Nearby!",
                  body: structuredBody,
                  launchImage: ""
                }
              }
            }
          },
          data: {
            deal_id: String(id),
            click_action: "FLUTTER_NOTIFICATION_CLICK",
            type: "ASSIGNMENT",
            customer_name: name || "",
            customer_mobile: cleanMobile || "",
            customer_address: street || "",
            leadId: String(id),
            customerMobile: cleanMobile || "",
            customerName: name || "",
            address: street || "",
          },
          tokens: surveyorTokens,
        };

        const response = await admin.messaging().sendEachForMulticast(message);
        console.log(`🚀 Dispatch Notification -> Sent to: ${surveyorNumber} (Success count: ${response.successCount})`);
      } else {
        console.log(`⚠️ No active FCM device tokens registered for surveyor: ${surveyorNumber}`);
      }

      return c.json({ success: true, message: "Deal assignment complete and surveyor notified smoothly." }, 200);
    });

  } catch (err) {
    console.error("❌ Zoho Assignment Webhook Error:", err.message);
    return c.json({ error: "Internal server error during Zoho assignment pipeline" }, 500);
  }
};


export const getSurveyorDeals = async (c) => {
  try {
    // 1. Grab query params from the incoming request
    const query = c.req.query();
    const surveyorNumber = query.surveyorNumber;

    if (!surveyorNumber) {
      return c.json({ error: "Missing surveyor identity verification parameter" }, 400);
    }

    // 2. Fixed pagination limit (always 20 cards per page)
    const page = Math.max(1, parseInt(query.page || "1", 10));
    const limit = 20;
    const skip = (page - 1) * limit;

    return await withDatabase(MONGODB_URI, async (db) => {
      const filter = {
        $or: [
          { assignedTo: surveyorNumber },
          { followUpAssignedTo: surveyorNumber }
        ]
      };

      // 3. Run query (with _id tie-breaker for stable pagination) and total count concurrently
      const [assignedDeals, totalDeals] = await Promise.all([
        db.collection("deals")
          .find(filter)
          .sort({ assignedAt: -1, _id: -1 }) // Newest jobs first, deterministic tie-breaker
          .skip(skip)
          .limit(limit)
          .toArray(),
        db.collection("deals").countDocuments(filter)
      ]);

      const totalPages = Math.ceil(totalDeals / limit);
      const hasMore = page < totalPages;

      console.log(
        `📱 Surveyor Workspace [${surveyorNumber}] - Page ${page}/${totalPages || 1} loaded. Sent ${assignedDeals.length} tasks (Total: ${totalDeals}).`
      );

      // 4. Return deals along with metadata tailored for React Native FlatList
      return c.json({
        success: true,
        deals: assignedDeals,
        pagination: {
          total: totalDeals,
          page,
          limit,
          totalPages,
          hasMore // Tells React Native's onEndReached whether to fetch next page
        }
      }, 200);
    });

  } catch (err) {
    console.error("❌ Fetch Surveyor Dashboard Exception:", err.message);
    return c.json({ error: "Failed to pull surveyor task workspace" }, 500);
  }
};

export const addDealNote = async (c) => {
  try {
    const contentType = c.req.header("content-type") || "";
    let deal_id, content, state;
    let imageFiles = [];

    console.log(`📩 [addDealNote] Incoming request | Content-Type: "${contentType}"`);

    // 1. Parse JSON (text-only) OR multipart/form-data (with single/multiple images)
    if (contentType.includes("multipart/form-data")) {
      const body = await c.req.parseBody({ all: true });
      console.log(`📦 [addDealNote] Multipart keys received:`, Object.keys(body));

      deal_id = Array.isArray(body.deal_id) ? body.deal_id[0] : body.deal_id;
      content = Array.isArray(body.content) ? body.content[0] : body.content;
      state = Array.isArray(body.state) ? body.state[0] : body.state;

      // Accept single or multiple files under images / image / files / file
      const rawFiles = body.images ?? body.image ?? body.files ?? body.file;
      imageFiles = (Array.isArray(rawFiles) ? rawFiles : rawFiles ? [rawFiles] : []).filter(
        (f) => f && typeof f === "object" && typeof f.arrayBuffer === "function"
      );

      if (imageFiles.length > 0) {
        console.log(
          `📸 [addDealNote] Photos RECEIVED for Deal [${deal_id}]: ${imageFiles.length} file(s) ->`,
          imageFiles.map((f) => `${f.name || "unnamed"} (${f.size ?? "?"} bytes)`)
        );
      } else {
        console.log(
          `⚠️ [addDealNote] Multipart request for Deal [${deal_id}] had NO valid photo files under keys (images/image/files/file).`
        );
      }
    } else {
      const body = await c.req.json();
      ({ deal_id, content, state } = body);
      console.log(
        `📝 [addDealNote] JSON request (no photos) for Deal [${deal_id}] | Keys:`,
        Object.keys(body)
      );
    }

    const trimmedContent = content ? String(content).trim() : "";

    // 2. Validation (content is optional if at least one image is attached)
    if (!deal_id) {
      return c.json({ error: "Missing required parameter: 'deal_id'" }, 400);
    }

    if (!trimmedContent && imageFiles.length === 0) {
      return c.json(
        { error: "Missing required parameter: provide 'content' or at least one image" },
        400
      );
    }

    return await withDatabase(MONGODB_URI, async (db) => {
      const uploadedLinks = [];

      // 3. Upload images to Zoho WorkDrive "site" folder if present
      if (imageFiles.length > 0) {
        console.log(`🔄 [addDealNote] Resolving WorkDrive "site" folder for Deal [${deal_id}] | State: [${state}]`);
        const siteFolderResponse = await getOrCreateLeadsSEFolder(deal_id, "site", state);
        const siteFolderId =
          typeof siteFolderResponse === "object" ? siteFolderResponse.id : siteFolderResponse;

        if (!siteFolderId) {
          console.error(`❌ [addDealNote] Failed to resolve site folder for Deal [${deal_id}]`);
          return c.json({ error: "Failed to resolve Zoho WorkDrive site folder" }, 500);
        }

        for (let i = 0; i < imageFiles.length; i++) {
          const file = imageFiles[i];
          const safeName = (file.name || `note_image_${i + 1}.jpg`).replace(/[^\w.\-]/g, "_");
          const fileName = `Note_${deal_id}_${Date.now()}_${i + 1}_${safeName}`;
          const tempFilePath = path.join(process.cwd(), fileName);

          try {
            const buffer = Buffer.from(await file.arrayBuffer());
            await fs.promises.writeFile(tempFilePath, buffer);

            const uploadResult = await uploadToZohoWorkDrive(
              tempFilePath,
              fileName,
              siteFolderId
            );

            console.log(`☁️ [addDealNote] WorkDrive upload result [${i + 1}]:`, JSON.stringify(uploadResult));

            const previewUrl = uploadResult?.fileId
              ? `https://workdrive.zoho.in/file/${uploadResult.fileId}`
              : toPreviewUrl(uploadResult?.url, uploadResult?.fileId);

            if (previewUrl) {
              uploadedLinks.push(formatZohoUrl(previewUrl));
            } else {
              console.warn(`⚠️ [addDealNote] No previewUrl generated for file [${fileName}]`);
            }
          } finally {
            fs.unlink(tempFilePath, (err) => {
              if (err && err.code !== "ENOENT") {
                console.error("❌ Error deleting temp note image:", err.message);
              }
            });
          }
        }
      }

      // 4. Build Note_Content with navigable individual links
      let finalNoteContent = trimmedContent;
      if (uploadedLinks.length > 0) {
        const linksText =
          uploadedLinks.length === 1
            ? `Image: ${uploadedLinks[0]}`
            : `Images:\n${uploadedLinks.map((url, idx) => `${idx + 1}. ${url}`).join("\n")}`;

        finalNoteContent = finalNoteContent
          ? `${finalNoteContent}\n\n${linksText}`
          : linksText;
      }

      // 5. Retrieve Zoho Access Token & Attach Note to Deal
      const zohoToken = await getZohoAccessToken(db);

      const notePayload = {
        Note_Title: "Note",
        Note_Content: finalNoteContent
      };

      const zohoResponse = await fetch(`https://www.zohoapis.in/crm/v8/Deals/${deal_id}/Notes`, {
        method: "POST",
        headers: {
          Authorization: `Zoho-oauthtoken ${zohoToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ data: [notePayload] })
      });

      const result = await zohoResponse.json();

      if (!zohoResponse.ok || (result.data && result.data[0]?.status === "error")) {
        console.error("❌ Zoho CRM Note creation error:", JSON.stringify(result));
        return c.json(
          {
            error: "Failed to create note in Zoho CRM",
            details: result
          },
          zohoResponse.status >= 400 ? zohoResponse.status : 500
        );
      }

      console.log(
        `✅ Note added to Deal [${deal_id}] successfully | Photos received: ${imageFiles.length} | Links attached: ${uploadedLinks.length}`
      );
      return c.json({
        success: true,
        message: "Note added successfully",
        uploadedImages: uploadedLinks,
        data: result.data?.[0] || result
      });
    });
  } catch (error) {
    console.error("❌ Error in addDealNote handler:", error.message);
    return c.json({ error: "Internal Server Error", details: error.message }, 500);
  }
};


export const zohoDealCreatedWebhook = async (c) => {
  try {
    let payload;
    const contentType = c.req.header("content-type") || "";
    if (contentType.includes("application/json")) {
      payload = await c.req.json();
    } else {
      payload = await c.req.parseBody();
    }

    console.log("📥 Incoming Zoho Deal Created Webhook:", payload);

    const dealId = payload.deal_id || payload.id || payload.Deal_Id;
    const dealName = payload.deal_name || payload.Deal_Name;
    const mobile = payload.mobile || payload.Mobile || payload.phone;
    const district = payload.district || payload.District;
    const state = payload.state || payload.State;
    const createdBy = payload.created_by || payload.Created_By;
    const emp_mail = payload.emp_mail;
    const emp_mobile = payload.emp_mobile;

    if (!dealId) {
      return c.json({ error: "Missing deal_id in payload" }, 400);
    }

    return await withDatabase(MONGODB_URI, async (db) => {
      // 1. Log or update the creator in emp_info
      await trackEmployeeDealCreation(db, { createdBy, emp_mail, emp_mobile });

      // 2. Safe upsert of the new deal skeleton
      const result = await db.collection("deals").updateOne(
        { deal_id: String(dealId) },
        {
          $setOnInsert: {
            deal_id: String(dealId),
            deal_name: dealName || null,
            mobile: mobile || null,
            District: district || null,
            state: state || null,
            CreatedBy: createdBy || null,
            emp_mail: emp_mail || null,
            emp_mobile: emp_mobile || null,
            siteSurveyStatus: "Not-Assigned",
            assignedTo: null,
            assignedAt: null,
            rejections: [],
            createdAt: new Date()
          },
          $set: {
            updatedAt: new Date()
          }
        },
        { upsert: true }
      );

      console.log(`✅ [Zoho Webhook] Deal created/synced as unassigned: ${dealId}`);
      return c.json({ success: true, message: "Deal synced as unassigned", result });
    });

  } catch (err) {
    console.error("❌ Zoho Deal Created Webhook Exception:", err.message);
    return c.json({ error: err.message }, 500);
  }
};


async function getNextEmpSequence(db, sequenceName = "emp_dummy_mobile") {
  const result = await db.collection("counters").findOneAndUpdate(
    { _id: sequenceName },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: "after" }
  );

  // If newly created or counter has not reached 1000 yet, initialize at 1000
  if (!result || result.seq <= 1000) {
    await db.collection("counters").updateOne(
      { _id: sequenceName },
      { $set: { seq: 1000 } }
    );
    return "1000";
  }

  return String(result.seq);
}


export async function trackEmployeeDealCreation(db, { createdBy, emp_mail, emp_mobile }) {
  const cleanName = createdBy ? String(createdBy).trim() : null;
  const cleanEmail = emp_mail ? String(emp_mail).trim().toLowerCase() : null;
  let cleanMobile = emp_mobile ? String(emp_mobile).replace(/\D/g, '').replace(/^91/, '') : null;

  // Ignore if no identifiable creator info exists
  if (!cleanName && !cleanEmail) {
    return null;
  }

  // Find existing employee record by email (preferred) or name
  const empFilter = cleanEmail ? { email: cleanEmail } : { name: cleanName };
  const existingEmp = await db.collection("emp_info").findOne(empFilter);

  if (existingEmp) {
    const updates = {
      $inc: { dealsCreatedCount: 1 },
      $set: { updatedAt: new Date() }
    };

    // If existing record was missing mobile or name and we have it now, patch it
    if (!existingEmp.mobile && cleanMobile) {
      updates.$set.mobile = cleanMobile;
    }
    if (!existingEmp.name && cleanName) {
      updates.$set.name = cleanName;
    }

    await db.collection("emp_info").updateOne({ _id: existingEmp._id }, updates);
    return existingEmp._id;
  }

  // If new employee has no mobile provided, generate dummy mobile (1000, 1001, etc.)
  if (!cleanMobile) {
    cleanMobile = await getNextEmpSequence(db);
  }

  const newEmpDoc = {
    name: cleanName || "Unknown Employee",
    email: cleanEmail,
    mobile: cleanMobile,
    dealsCreatedCount: 1,
    createdAt: new Date(),
    updatedAt: new Date()
  };

  const insertResult = await db.collection("emp_info").insertOne(newEmpDoc);
  console.log(`👤 New employee logged in emp_info: ${newEmpDoc.name} (Mobile: ${cleanMobile})`);
  return insertResult.insertedId;
}