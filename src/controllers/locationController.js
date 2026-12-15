import { withDatabase } from '../utils/config.js'; 

const MONGODB_URI = process.env.MONGODB_URI;

const parseTime = (timeStr) => {
  const [time, modifier] = timeStr.split(' ');
  let [hours, minutes] = time.split(':').map(Number);
  if (modifier === 'PM' && hours !== 12) hours += 12;
  if (modifier === 'AM' && hours === 12) hours = 0;
  return hours * 60 + minutes;
};

const epochToDateTime = (epoch) => {
  const IST_OFFSET = 5.5 * 60 * 60 * 1000;
  const istDate = new Date(epoch + IST_OFFSET);
  const year = istDate.getUTCFullYear();
  const month = String(istDate.getUTCMonth() + 1).padStart(2, '0');
  const day = String(istDate.getUTCDate()).padStart(2, '0');
  const date = `${year}${month}${day}`;

  let hours = istDate.getUTCHours();
  const minutes = String(istDate.getUTCMinutes()).padStart(2, '0');
  const modifier = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12 || 12;
  const time = `${String(hours).padStart(2, '0')}:${minutes} ${modifier}`;

  return { date, time };
};

export const addLocation = async (c) => {
  try {
    const { phoneNo, latitude, longitude, epoch } = await c.req.json();
    if (!phoneNo || !latitude || !longitude || !epoch) {
      return c.json({ error: "Required fields missing!" }, 400);
    }

    const { date, time } = epochToDateTime(epoch);
    const newEntry = { time, latitude, longitude, isLatest: true };

    return await withDatabase(MONGODB_URI, async (db) => {
      const doc = await db.collection("locations").findOne({ phoneNo });

      if (!doc || !doc[date]) {
        // Handle first entry of the day
        await db.collection("locations").updateOne(
          { phoneNo },
          { $push: { [date]: newEntry } },
          { upsert: true }
        );
      } else {
        // Recalculate based on time-strings to handle network lag/out-of-order pings
        const entries = [...doc[date], newEntry];
        let latestTime = -1;
        let latestIndex = -1;

        entries.forEach((entry, index) => {
          const entryTime = parseTime(entry.time);
          if (entryTime >= latestTime) {
            latestTime = entryTime;
            latestIndex = index;
          }
        });

        const updatedEntries = entries.map((entry, index) => ({
          ...entry,
          isLatest: index === latestIndex
        }));

        await db.collection("locations").updateOne(
          { phoneNo },
          { $set: { [date]: updatedEntries } }
        );
      }
      return c.json({ message: "Location saved successfully!" });
    });
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
};

export const getLocationByTime = async (c) => {
  try {
    const { mobiles, date, startTime, endTime } = await c.req.json();
    if (!mobiles || !date || !startTime || !endTime) return c.json({ error: "Missing fields" }, 400);

    const start = parseTime(startTime);
    const end = parseTime(endTime);

    return await withDatabase(MONGODB_URI, async (db) => {
      const docs = await db.collection("locations").find({ phoneNo: { $in: mobiles } }).toArray();
      const result = docs.map((doc) => {
        const entries = doc[date] || [];
        const filtered = entries.filter((entry) => {
          const entryTime = parseTime(entry.time);
          return entryTime >= start && entryTime <= end;
        });
        return { phoneNo: doc.phoneNo, entries: filtered };
      });
      return c.json(result);
    });
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
};

export const getCurrentLocation = async (c) => {
  try {
    const { mobiles } = await c.req.json();
    if (!mobiles) return c.json({ error: "mobiles is required!" }, 400);

    const { date } = epochToDateTime(Date.now());

    return await withDatabase(MONGODB_URI, async (db) => {
      const docs = await db.collection("locations").find({ phoneNo: { $in: mobiles } }).toArray();
      const result = docs.map((doc) => {
        const entries = doc[date] || [];
        const latest = entries.find((entry) => entry.isLatest === true);
        return { phoneNo: doc.phoneNo, currentLocation: latest || null };
      });
      return c.json(result);
    });
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
};

/**
 * Calculates road distance in kilometers using Google Routes API (v2)
 */
async function fetchGoogleDistanceKm(startLat, startLng, siteLat, siteLng) {
  const apiKey = process.env.GOOGLE_MAPS_API_KEY;
  if (!apiKey) {
    throw new Error("GOOGLE_MAPS_API_KEY is not configured in environment variables");
  }

  const payload = {
    origin: {
      location: {
        latLng: {
          latitude: Number(startLat),
          longitude: Number(startLng)
        }
      }
    },
    destination: {
      location: {
        latLng: {
          latitude: Number(siteLat),
          longitude: Number(siteLng)
        }
      }
    },
    travelMode: "DRIVE"
  };

  const res = await fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": apiKey,
      "X-Goog-FieldMask": "routes.distanceMeters,routes.duration"
    },
    body: JSON.stringify(payload)
  });

  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Routes API HTTP error: ${res.status} - ${errorText}`);
  }

  const data = await res.json();


  const route = data.routes?.[0];
  if (!route) {
    throw new Error("No route found between coordinates");
  }

  // If distanceMeters is omitted, Google calculated 0 meters (start and end are the same spot)
  const distanceMeters = route.distanceMeters ?? 0;
  const distanceKm = Math.round((distanceMeters / 1000) * 100) / 100;
  return distanceKm;
}

export const saveDealDistance = async (c) => {
  try {
    const body = await c.req.json();

    const {
      deal_id,
      state,
      deal_name,
      mobile,
      surveyor_name,
      type, // "installation" for multi-day array tracking, otherwise "surveyor"
      visit_count,
      visitCount,
      no_of_visits,
      to_home,
      to_office,
      start_latitude,
      start_longitude,
      site_latitude,
      site_longitude,
      home_latitude,
      home_longitude,
      start_lat,
      start_lng,
      site_lat,
      site_lng,
      home_lat,
      home_lng
    } = body;

    // Resolve lat/lng from common naming variants
    const resolvedStartLat = start_latitude ?? start_lat;
    const resolvedStartLng = start_longitude ?? start_lng;
    const resolvedSiteLat = site_latitude ?? site_lat;
    const resolvedSiteLng = site_longitude ?? site_lng;
    const resolvedHomeLat = home_latitude ?? home_lat;
    const resolvedHomeLng = home_longitude ?? home_lng;

    // Resolve optional visit_count
    const rawVisitCount = visit_count ?? visitCount ?? no_of_visits;
    const hasVisitCount =
      rawVisitCount !== undefined &&
      rawVisitCount !== null &&
      String(rawVisitCount).trim() !== "";
    const parsedVisitCount = hasVisitCount
      ? Number.isNaN(Number(rawVisitCount))
        ? rawVisitCount
        : Number(rawVisitCount)
      : undefined;

    const hasStartAndSiteCoords =
      resolvedStartLat !== undefined &&
      resolvedStartLat !== null &&
      resolvedStartLng !== undefined &&
      resolvedStartLng !== null &&
      resolvedSiteLat !== undefined &&
      resolvedSiteLat !== null &&
      resolvedSiteLng !== undefined &&
      resolvedSiteLng !== null;

    const hasHomeCoords =
      resolvedHomeLat !== undefined &&
      resolvedHomeLat !== null &&
      resolvedHomeLng !== undefined &&
      resolvedHomeLng !== null;

    const isInstallation = type && String(type).toLowerCase() === "installation";
    const timestamp = new Date();

    // =========================================================================
    // FLOW A: Home-Only Update (Fetch site_location from deal_distance)
    // =========================================================================
    if (hasHomeCoords && !hasStartAndSiteCoords) {
      if (!deal_id) {
        return c.json({ error: "deal_id is required!" }, 400);
      }

      return await withDatabase(MONGODB_URI, async (db) => {
        const collection = db.collection("deal_distance");

        // Build query to find the matching deal_distance record
        const query = { deal_id };
        if (isInstallation) {
          query.type = "installation";
        } else {
          query.type = { $ne: "installation" };
          if (surveyor_name) query.surveyor_name = surveyor_name;
        }

        // Grab the latest matching record
        const existingRecord = await collection.findOne(query, {
          sort: { createdAt: -1 }
        });

        if (
          !existingRecord ||
          !existingRecord.site_location ||
          existingRecord.site_location.latitude === undefined ||
          existingRecord.site_location.longitude === undefined
        ) {
          return c.json(
            { error: "No existing deal_distance record with site_location found for this deal_id!" },
            404
          );
        }

        const calculatedToHomeKm = await fetchGoogleDistanceKm(
          existingRecord.site_location.latitude,
          existingRecord.site_location.longitude,
          resolvedHomeLat,
          resolvedHomeLng
        );

        const homeLocation = {
          latitude: Number(resolvedHomeLat),
          longitude: Number(resolvedHomeLng)
        };

        // --- Surveyor Home Update ---
        if (!isInstallation) {
          const surveyorHomeSet = {
            to_home: calculatedToHomeKm,
            home_location: homeLocation,
            updatedAt: timestamp
          };

          if (hasVisitCount) {
            surveyorHomeSet.visit_count = parsedVisitCount;
          }

          await collection.updateOne(
            { _id: existingRecord._id },
            { $set: surveyorHomeSet }
          );

          return c.json(
            {
              message: "Surveyor home distance updated successfully",
              to_home: calculatedToHomeKm
            },
            200
          );
        }

        // --- Installation Home Update (Updates totals + latest trip entry) ---
        const updateSet = {
          home_location: homeLocation,
          updatedAt: timestamp
        };

        if (hasVisitCount) {
          updateSet.visit_count = parsedVisitCount;
        }

        if (Array.isArray(existingRecord.trips) && existingRecord.trips.length > 0) {
          const lastIdx = existingRecord.trips.length - 1;
          updateSet[`trips.${lastIdx}.to_home`] = calculatedToHomeKm;
          updateSet[`trips.${lastIdx}.home_location`] = homeLocation;
          if (hasVisitCount) {
            updateSet[`trips.${lastIdx}.visit_count`] = parsedVisitCount;
          }
        }

        await collection.updateOne(
          { _id: existingRecord._id },
          {
            $inc: {
              to_home: calculatedToHomeKm,
              total_to_home: calculatedToHomeKm
            },
            $set: updateSet
          }
        );

        const newTotalHome =
          (existingRecord.total_to_home || existingRecord.to_home || 0) + calculatedToHomeKm;

        return c.json(
          {
            message: "Installation home distance updated successfully",
            day_to_home: calculatedToHomeKm,
            total_to_home: Number(newTotalHome.toFixed(2))
          },
          200
        );
      });
    }

    // =========================================================================
    // FLOW B: Standard Start -> Site Flow (with optional Site -> Home)
    // =========================================================================
    if (!deal_id || !deal_name || !mobile || !surveyor_name || !hasStartAndSiteCoords) {
      return c.json(
        {
          error: "deal_id, deal_name, mobile, surveyor_name, and valid start/site coordinates are required!"
        },
        400
      );
    }

    // Compute to_site (Start -> Site) and optional to_home (Site -> Home) in parallel
    const [calculatedToSiteKm, calculatedToHomeKm] = await Promise.all([
      fetchGoogleDistanceKm(
        resolvedStartLat,
        resolvedStartLng,
        resolvedSiteLat,
        resolvedSiteLng
      ),
      hasHomeCoords
        ? fetchGoogleDistanceKm(
            resolvedSiteLat,
            resolvedSiteLng,
            resolvedHomeLat,
            resolvedHomeLng
          )
        : Promise.resolve(null)
    ]);

    const finalToHome = hasHomeCoords ? calculatedToHomeKm : to_home;

    const currentTrip = {
      date: timestamp,
      to_site: calculatedToSiteKm,
      start_location: {
        latitude: Number(resolvedStartLat),
        longitude: Number(resolvedStartLng)
      },
      site_location: {
        latitude: Number(resolvedSiteLat),
        longitude: Number(resolvedSiteLng)
      }
    };

    if (hasHomeCoords) {
      currentTrip.home_location = {
        latitude: Number(resolvedHomeLat),
        longitude: Number(resolvedHomeLng)
      };
    }
    if (finalToHome !== undefined && finalToHome !== null) {
      currentTrip.to_home = finalToHome;
    }
    if (to_office !== undefined && to_office !== null) {
      currentTrip.to_office = to_office;
    }
    if (hasVisitCount) {
      currentTrip.visit_count = parsedVisitCount;
    }

    return await withDatabase(MONGODB_URI, async (db) => {
      const collection = db.collection("deal_distance");

      // --- Surveyor Flow: Always insert a new record ---
      if (!isInstallation) {
        const distanceData = {
          deal_id,
          type: "surveyor",
          deal_name,
          mobile,
          state,
          to_site: calculatedToSiteKm,
          surveyor_name,
          start_location: currentTrip.start_location,
          site_location: currentTrip.site_location,
          createdAt: timestamp
        };

        if (currentTrip.home_location) distanceData.home_location = currentTrip.home_location;
        if (finalToHome !== undefined && finalToHome !== null) distanceData.to_home = finalToHome;
        if (to_office !== undefined && to_office !== null) distanceData.to_office = to_office;
        if (hasVisitCount) distanceData.visit_count = parsedVisitCount;

        await collection.insertOne(distanceData);
        return c.json({ message: "Deal distance saved successfully" }, 201);
      }

      // --- Installation Flow: Single document per deal with daily trips array ---
      const existingInstallation = await collection.findOne({
        deal_id,
        type: "installation"
      });

      if (!existingInstallation) {
        const initialInstallationData = {
          deal_id,
          type: "installation",
          deal_name,
          mobile,
          state,
          surveyor_name,
          to_site: calculatedToSiteKm,
          total_to_site: calculatedToSiteKm,
          trip_count: 1,
          start_location: currentTrip.start_location,
          site_location: currentTrip.site_location,
          trips: [{ trip_number: 1, ...currentTrip }],
          createdAt: timestamp,
          updatedAt: timestamp
        };

        if (currentTrip.home_location) {
          initialInstallationData.home_location = currentTrip.home_location;
        }
        if (finalToHome !== undefined && finalToHome !== null) {
          initialInstallationData.to_home = finalToHome;
          if (typeof finalToHome === "number") {
            initialInstallationData.total_to_home = finalToHome;
          }
        }
        if (to_office !== undefined && to_office !== null) {
          initialInstallationData.to_office = to_office;
        }
        if (hasVisitCount) {
          initialInstallationData.visit_count = parsedVisitCount;
        }

        await collection.insertOne(initialInstallationData);

        return c.json({
          message: "Installation distance initialized (Day 1)",
          trip_number: 1,
          day_to_site: calculatedToSiteKm,
          total_to_site: calculatedToSiteKm,
          ...(finalToHome !== undefined && finalToHome !== null
            ? { day_to_home: finalToHome, total_to_home: finalToHome }
            : {})
        }, 201);
      } else {
        const nextTripNumber =
          (existingInstallation.trips?.length || existingInstallation.trip_count || 1) + 1;

        const incFields = {
          to_site: calculatedToSiteKm,
          total_to_site: calculatedToSiteKm,
          trip_count: 1
        };

        const updateFields = {
          updatedAt: timestamp,
          start_location: currentTrip.start_location,
          site_location: currentTrip.site_location
        };

        if (currentTrip.home_location) {
          updateFields.home_location = currentTrip.home_location;
        }

        if (typeof finalToHome === "number") {
          incFields.to_home = finalToHome;
          incFields.total_to_home = finalToHome;
        } else if (finalToHome !== undefined && finalToHome !== null) {
          updateFields.to_home = finalToHome;
        }

        if (to_office !== undefined && to_office !== null) {
          updateFields.to_office = to_office;
        }

        if (hasVisitCount) {
          updateFields.visit_count = parsedVisitCount;
        }

        await collection.updateOne(
          { _id: existingInstallation._id },
          {
            $inc: incFields,
            $set: updateFields,
            $push: {
              trips: { trip_number: nextTripNumber, ...currentTrip }
            }
          }
        );

        const newTotalSite =
          (existingInstallation.total_to_site || existingInstallation.to_site || 0) +
          calculatedToSiteKm;
        const newTotalHome =
          typeof finalToHome === "number"
            ? (existingInstallation.total_to_home || existingInstallation.to_home || 0) +
              finalToHome
            : undefined;

        return c.json({
          message: `Installation distance added (Day ${nextTripNumber})`,
          trip_number: nextTripNumber,
          day_to_site: calculatedToSiteKm,
          total_to_site: Number(newTotalSite.toFixed(2)),
          ...(newTotalHome !== undefined
            ? { day_to_home: finalToHome, total_to_home: Number(newTotalHome.toFixed(2)) }
            : {})
        }, 200);
      }
    });
  } catch (err) {
    console.error("❌ saveDealDistance execution failed:", err.message);
    return c.json({ error: err.message }, 500);
  }
};


export const recordAttendance = async (c) => {
  try {
    const body = await c.req.json();
    const { mobilenumber, number, role, checkin, checkout } = body;

    // 1. Normalize and validate mobile number
    let phoneNo = mobilenumber || number;
    if (!phoneNo) {
      return c.json({ error: "Mobile number is required (mobilenumber or number)" }, 400);
    }

    phoneNo = String(phoneNo).replace(/\D/g, "");
    if (phoneNo.length === 12 && phoneNo.startsWith("91")) {
      phoneNo = phoneNo.substring(2);
    }

    // 2. Validate that at least checkin or checkout is provided
    if (!checkin && !checkout) {
      return c.json({ error: "Either 'checkin' or 'checkout' time must be provided" }, 400);
    }

    // 3. Resolve the date key (YYYY-MM-DD)
    const targetTimestamp = checkin || checkout;
    const parsedDate = !isNaN(new Date(targetTimestamp).getTime())
      ? new Date(targetTimestamp)
      : new Date();
    const dateStr = parsedDate.toISOString().split("T")[0];

    return await withDatabase(MONGODB_URI, async (db) => {
      const collection = db.collection("attendance");

      // 4. Ensure document exists for this phone number
      await collection.updateOne(
        { phoneNo },
        {
          $setOnInsert: { phoneNo, history: [] },
          $set: {
            updatedAt: new Date(),
            ...(role ? { role } : {})
          }
        },
        { upsert: true }
      );

      // Fetch the current document to inspect the day's existing sessions
      const userDoc = await collection.findOne({ phoneNo });
      const dayRecord = (userDoc.history || []).find((h) => h.date === dateStr);

      if (!dayRecord) {
        // First entry of the day -> create the date record with its first session
        const initialSession = {
          ...(checkin ? { checkin } : {}),
          ...(checkout ? { checkout } : {})
        };

        await collection.updateOne(
          { phoneNo },
          {
            $push: {
              history: {
                date: dateStr,
                sessions: [initialSession]
              }
            }
          }
        );
      } else {
        // Date entry exists -> determine session update
        const sessions = dayRecord.sessions || [];
        const lastSessionIndex = sessions.length - 1;
        const lastSession = sessions[lastSessionIndex];

        if (checkin && !checkout) {
          // New check-in -> append a new session to the day's list
          await collection.updateOne(
            { phoneNo, "history.date": dateStr },
            {
              $push: {
                "history.$.sessions": { checkin }
              }
            }
          );
        } else if (checkout && !checkin) {
          // Check-out only -> close the latest session if open, else create a new session entry
          if (lastSession && !lastSession.checkout) {
            const fieldKey = `history.$.sessions.${lastSessionIndex}.checkout`;
            await collection.updateOne(
              { phoneNo, "history.date": dateStr },
              { $set: { [fieldKey]: checkout } }
            );
          } else {
            await collection.updateOne(
              { phoneNo, "history.date": dateStr },
              {
                $push: {
                  "history.$.sessions": { checkout }
                }
              }
            );
          }
        } else {
          // Both checkin & checkout provided together
          await collection.updateOne(
            { phoneNo, "history.date": dateStr },
            {
              $push: {
                "history.$.sessions": { checkin, checkout }
              }
            }
          );
        }
      }

      return c.json({
        success: true,
        message: "Attendance recorded successfully",
        phoneNo,
        date: dateStr,
        data: {
          role: role || undefined,
          checkin: checkin || undefined,
          checkout: checkout || undefined
        }
      });
    });
  } catch (err) {
    console.error("❌ Attendance Record Error Exception:", err.message);
    return c.json({ error: "Internal server error", details: err.message }, 500);
  }
};
