import { defineSchedule } from "eve/schedules";
import { memorySchedules } from "../lib/jobs.js";

export default defineSchedule(memorySchedules.changes);
