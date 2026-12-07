import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// Respaldo diario único de los webhooks de COR (todas las tareas/proyectos no finalizados en una sola pasada), a las 23:40 de Ecuador continental (UTC-5).
crons.daily(
  "scheduled cor inbound sync",
  { hourUTC: 4, minuteUTC: 40 },
  internal.data.corInboundSync.runScheduledFullInboundSyncAction,
  {}
);

// Una vez al día, 01:17 Ecuador continental (UTC-5).
// crons.cron(
//   "daily COR user status sync",
//   "17 6 * * *",
//   internal.data.corUsersActions.syncInactiveCorUsersDaily,
//   {},
// );

crons.interval("sync manual task panel entries", { minutes: 1 }, internal.data.taskPanelSync.sweep, {});

crons.interval("send new external task emails", { minutes: 1 }, internal.data.taskCreationNotifications.sweep, {});

crons.interval("send comment mention emails", { minutes: 1 }, internal.data.commentNotifications.sweep, {});
crons.interval("send external task status emails", { minutes: 1 }, internal.data.taskStatusNotifications.sweep, {});

crons.daily("reconcile analytics changes", { hourUTC: 5, minuteUTC: 10 }, internal.analytics.jobs.nightly, {});

export default crons;
