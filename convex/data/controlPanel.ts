import { v } from "convex/values";
import { query } from "../_generated/server";
import { getAuthUserId } from "@convex-dev/auth/server";
import { createBoardLabelReader } from "../lib/boardLabel";
import { getAuthorName } from "../lib/authorName";
import { isInternalUserActive } from "../lib/internalUserStatus";

async function isExternalUser(ctx: any, userId: any) {
  const approvedExternalUser = await ctx.db
    .query("approvedExternalUsers")
    .withIndex("by_user", (q: any) => q.eq("userId", userId))
    .unique();
  return Boolean(approvedExternalUser);
}

function formatUserName(user: Record<string, unknown> | null) {
  if (!user) return undefined;
  const name = typeof user.name === "string" ? user.name.trim() : "";
  const email = typeof user.email === "string" ? user.email.trim() : "";
  return name || email || undefined;
}

type ActiveTaskStatus = "active" | undefined;

async function collectActiveTasksByIndex(
  ctx: any,
  buildQuery: (convexStatus: ActiveTaskStatus) => any,
) {
  const tasks = [];
  const activeStatuses: ActiveTaskStatus[] = ["active", undefined];

  for (const convexStatus of activeStatuses) {
    tasks.push(...(await buildQuery(convexStatus).collect()));
  }

  return tasks;
}

function trimDescriptionPreview(description: unknown, maxLength = 800) {
  if (typeof description !== "string") return undefined;
  return description.length > maxLength
    ? `${description.slice(0, maxLength)}…`
    : description;
}

function projectTaskListItem(
  task: any,
  creatorInfo: { createdByName?: string; createdByEmail?: string },
  boardLabel: { name: string; color?: string } | undefined,
) {
  return {
    _id: task._id,
    _creationTime: task._creationTime,
    title: task.title,
    description: trimDescriptionPreview(task.description),
    deadline: task.deadline,
    deliverablesCount: task.deliverablesCount,
    priority: task.priority,
    strategicPriority: task.strategicPriority,
    status: task.status,
    threadId: task.threadId,
    createdBy: task.createdBy,
    ...creatorInfo,
    corTaskId: task.corTaskId,
    corProjectId: task.corProjectId,
    corSyncStatus: task.corSyncStatus,
    corSyncError: task.corSyncError,
    corSyncedAt: task.corSyncedAt,
    corTaskMissingInCOR: task.corTaskMissingInCOR,
    corProjectMissingInCOR: task.corProjectMissingInCOR,
    corClientId: task.corClientId,
    corClientName: task.corClientName,
    lastLocalEditAt: task.lastLocalEditAt,
    projectId: task.projectId,
    source: task.source,
    brandName: task.brandName,
    boardLabel,
    clientBrandId: task.clientBrandId,
    brandId: task.brandId,
    subBrandId: task.subBrandId,
    productId: task.productId,
    subBrandName: task.subBrandName,
    trelloCardId: task.trelloCardId,
    trelloCardUrl: task.trelloCardUrl,
    trelloSyncStatus: task.trelloSyncStatus,
    trelloSyncError: task.trelloSyncError,
    trelloSyncedAt: task.trelloSyncedAt,
  };
}

function projectSummaryItem(project: any, fallbackKey: string, task: any) {
  if (!project) {
    return {
      _id: fallbackKey,
      name: "Sin proyecto",
      status: "active",
      createdBy: task.createdBy,
      threadId: task.threadId,
    };
  }
  return {
    _id: project._id,
    _creationTime: project._creationTime,
    name: project.name,
    status: project.status,
    endDate: project.endDate,
    source: project.source,
  };
}

function createCreatorInfoReader(ctx: any) {
  const creatorInfoById = new Map<
    string,
    { createdByName?: string; createdByEmail?: string }
  >();
  return async (createdBy: unknown) => {
    if (typeof createdBy !== "string" || !createdBy) return {};
    if (creatorInfoById.has(createdBy)) return creatorInfoById.get(createdBy)!;

    const userId = ctx.db.normalizeId("users", createdBy);
    const user = userId
      ? ((await ctx.db.get(userId)) as Record<string, unknown> | null)
      : null;
    const info = {
      createdByName: await getAuthorName(
        ctx,
        userId,
        formatUserName(user) || "Usuario",
      ),
      createdByEmail:
        typeof user?.email === "string" ? user.email.trim() : undefined,
    };
    creatorInfoById.set(createdBy, info);
    return info;
  };
}

export const listMyClients = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    if (await isExternalUser(ctx, userId)) return [];
    if (!(await isInternalUserActive(ctx, userId))) return [];

    const assignments = await ctx.db
      .query("clientUserAssignments")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();

    if (assignments.length === 0) return [];

    const fullClientIds = new Set<string>();
    const brandIds = new Set<string>();
    const authorizedClientIds = new Set<string>();

    for (const assignment of assignments) {
      authorizedClientIds.add(String(assignment.clientId));
      if (assignment.brandId) {
        brandIds.add(String(assignment.brandId));
      } else {
        fullClientIds.add(String(assignment.clientId));
      }
    }

    const clientsById = new Map<string, any>();
    for (const clientId of authorizedClientIds) {
      const client = await ctx.db.get(clientId as any);
      if (client) clientsById.set(clientId, client);
    }

    const brandsById = new Map<string, any>();
    for (const brandId of brandIds) {
      const brand = await ctx.db.get(brandId as any);
      if (brand) brandsById.set(brandId, brand);
    }

    for (const clientId of fullClientIds) {
      const clientBrands = await ctx.db
        .query("clientBrands")
        .withIndex("by_client", (q) => q.eq("clientId", clientId as any))
        .collect();
      for (const brand of clientBrands) {
        brandsById.set(String(brand._id), brand);
      }
    }

    return Array.from(clientsById.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((client) => {
        const clientId = String(client._id);
        const brands = Array.from(brandsById.values())
          .filter((brand) => String(brand.clientId) === clientId)
          .sort((a, b) => a.name.localeCompare(b.name));
        return {
          client: {
            _id: client._id,
            name: client.name,
            nomenclature: client.nomenclature,
            corClientId: client.corClientId,
          },
          brands: brands.map((brand) => ({
            _id: brand._id,
            name: brand.name,
            corBrandId: brand.corBrandId,
          })),
        };
      });
  },
});

export const listClientProjects = query({
  args: {
    clientId: v.id("corClients"),
    brandId: v.optional(v.id("clientBrands")),
    status: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    if (await isExternalUser(ctx, userId)) return null;
    if (!(await isInternalUserActive(ctx, userId))) return null;

    const userIdStr = String(userId);
    const assignments = await ctx.db
      .query("clientUserAssignments")
      .withIndex("by_client_and_user", (q) =>
        q.eq("clientId", args.clientId).eq("userId", userId),
      )
      .collect();

    if (assignments.length === 0) return null;

    const client = await ctx.db.get(args.clientId);
    if (!client) return null;

    const hasFullClient = assignments.some((assignment) => !assignment.brandId);
    const assignedBrandIds = new Set<string>(
      assignments
        .filter((assignment) => Boolean(assignment.brandId))
        .map((assignment) => String(assignment.brandId)),
    );

    const brandsById = new Map<string, any>();
    if (hasFullClient) {
      const clientBrands = await ctx.db
        .query("clientBrands")
        .withIndex("by_client", (q) => q.eq("clientId", args.clientId))
        .collect();
      for (const brand of clientBrands) {
        brandsById.set(String(brand._id), brand);
      }
    } else {
      for (const brandId of assignedBrandIds) {
        const brand = await ctx.db.get(brandId as any);
        if (brand && String((brand as any).clientId) === String(args.clientId)) {
          brandsById.set(brandId, brand);
        }
      }
    }

    const requestedBrandId = args.brandId ? String(args.brandId) : null;
    if (requestedBrandId && !brandsById.has(requestedBrandId)) {
      return null;
    }

    const tasksById = new Map<string, any>();
    const collectForBrand = async (brandId: string) => {
      const ownBrandTasks = await collectActiveTasksByIndex(
        ctx,
        (convexStatus) =>
          ctx.db
            .query("tasks")
            .withIndex(
              "by_createdBy_clientBrandId_convexStatus_status",
              (q: any) => {
                const byBrand = q
                  .eq("createdBy", userIdStr)
                  .eq("clientBrandId", brandId as any)
                  .eq("convexStatus", convexStatus);
                return args.status ? byBrand.eq("status", args.status) : byBrand;
              },
            ),
      );
      for (const task of ownBrandTasks) tasksById.set(String(task._id), task);

      const externalBrandTasks = await collectActiveTasksByIndex(
        ctx,
        (convexStatus) =>
          ctx.db
            .query("tasks")
            .withIndex(
              "by_clientBrandId_source_convexStatus_status",
              (q: any) => {
                const bySource = q
                  .eq("clientBrandId", brandId as any)
                  .eq("source", "external")
                  .eq("convexStatus", convexStatus);
                return args.status ? bySource.eq("status", args.status) : bySource;
              },
            ),
      );
      for (const task of externalBrandTasks)
        tasksById.set(String(task._id), task);
    };

    if (requestedBrandId) {
      await collectForBrand(requestedBrandId);
    } else if (hasFullClient) {
      const ownClientTasks = await collectActiveTasksByIndex(
        ctx,
        (convexStatus) =>
          ctx.db
            .query("tasks")
            .withIndex(
              "by_createdBy_clientId_convexStatus_status",
              (q: any) => {
                const byClient = q
                  .eq("createdBy", userIdStr)
                  .eq("clientId", args.clientId)
                  .eq("convexStatus", convexStatus);
                return args.status
                  ? byClient.eq("status", args.status)
                  : byClient;
              },
            ),
      );
      for (const task of ownClientTasks) tasksById.set(String(task._id), task);

      const externalClientTasks = await collectActiveTasksByIndex(
        ctx,
        (convexStatus) =>
          ctx.db
            .query("tasks")
            .withIndex("by_clientId_source_convexStatus_status", (q: any) => {
              const bySource = q
                .eq("clientId", args.clientId)
                .eq("source", "external")
                .eq("convexStatus", convexStatus);
              return args.status ? bySource.eq("status", args.status) : bySource;
            }),
      );
      for (const task of externalClientTasks)
        tasksById.set(String(task._id), task);
    } else {
      for (const brandId of brandsById.keys()) {
        await collectForBrand(brandId);
      }
    }

    const readBoardLabel = createBoardLabelReader(ctx);
    const getCreatorInfo = createCreatorInfoReader(ctx);
    const projectsById = new Map<string, any>();
    const tasks: any[] = [];

    for (const task of tasksById.values()) {
      if (task.source !== "external" && task.createdBy !== userIdStr) continue;
      if (String(task.clientId) !== String(args.clientId)) continue;

      if (task.clientBrandId) {
        if (!brandsById.has(String(task.clientBrandId))) continue;
      } else if (!hasFullClient || requestedBrandId) {
        continue;
      }

      tasks.push(
        projectTaskListItem(
          task,
          await getCreatorInfo(task.createdBy),
          await readBoardLabel(task.subBrandId),
        ),
      );

      if (task.projectId && !projectsById.has(String(task.projectId))) {
        const project = (await ctx.db.get(task.projectId as any)) as any;
        if (project && project.convexStatus !== "deleted") {
          projectsById.set(String(project._id), project);
        }
      }
    }

    const projectsMap = new Map<string, { project: any; tasks: any[] }>();
    const brandTaskCounts = new Map<string, number>();

    for (const task of tasks) {
      if (task.clientBrandId) {
        const key = String(task.clientBrandId);
        brandTaskCounts.set(key, (brandTaskCounts.get(key) ?? 0) + 1);
      }

      const projectKey = task.projectId
        ? String(task.projectId)
        : `task:${task._id}`;
      const project = task.projectId
        ? projectsById.get(String(task.projectId))
        : null;

      if (!projectsMap.has(projectKey)) {
        projectsMap.set(projectKey, {
          project: projectSummaryItem(project, projectKey, task),
          tasks: [],
        });
      }

      projectsMap.get(projectKey)!.tasks.push(task);
    }

    const brands = Array.from(brandsById.values()).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    const projects = Array.from(projectsMap.values()).sort((a, b) => {
      const aTime = Math.max(...a.tasks.map((task) => task._creationTime));
      const bTime = Math.max(...b.tasks.map((task) => task._creationTime));
      return bTime - aTime;
    });

    return {
      client: {
        _id: client._id,
        name: client.name,
        nomenclature: client.nomenclature,
        corClientId: client.corClientId,
      },
      brands: brands.map((brand) => ({
        _id: brand._id,
        name: brand.name,
        corBrandId: brand.corBrandId,
        taskCount: brandTaskCounts.get(String(brand._id)) ?? 0,
      })),
      taskCount: tasks.length,
      projectCount: projects.length,
      projects,
    };
  },
});

export const getTaskDetail = query({
  args: {
    taskId: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    if (await isExternalUser(ctx, userId)) return null;
    if (!(await isInternalUserActive(ctx, userId))) return null;

    const normalizedTaskId = ctx.db.normalizeId("tasks", args.taskId);
    if (!normalizedTaskId) return null;

    const task = await ctx.db.get(normalizedTaskId);
    if (
      !task ||
      task.convexStatus === "deleted" ||
      task.convexStatus === "archived"
    ) {
      return null;
    }

    const userIdStr = String(userId);
    if (task.source !== "external" && task.createdBy !== userIdStr) return null;
    if (!task.clientId) return null;

    const assignments = await ctx.db
      .query("clientUserAssignments")
      .withIndex("by_client_and_user", (q) =>
        q.eq("clientId", task.clientId!).eq("userId", userId),
      )
      .collect();
    if (assignments.length === 0) return null;

    const hasFullClient = assignments.some((assignment) => !assignment.brandId);
    if (task.clientBrandId) {
      const brand = await ctx.db.get(task.clientBrandId);
      if (!brand?.clientId || String(brand.clientId) !== String(task.clientId)) {
        return null;
      }
      const hasBrandAccess =
        hasFullClient ||
        assignments.some(
          (assignment) =>
            assignment.brandId &&
            String(assignment.brandId) === String(task.clientBrandId),
        );
      if (!hasBrandAccess) return null;
    } else if (!hasFullClient) {
      return null;
    }

    const getCreatorInfo = createCreatorInfoReader(ctx);
    const readBoardLabel = createBoardLabelReader(ctx);
    return {
      ...task,
      ...(await getCreatorInfo(task.createdBy)),
      boardLabel: await readBoardLabel(task.subBrandId),
    };
  },
});

export const listMyClientProjects = query({
  args: {
    status: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    if (await isExternalUser(ctx, userId)) return [];
    if (!(await isInternalUserActive(ctx, userId))) return [];

    const userIdStr = String(userId);
    const assignments = await ctx.db
      .query("clientUserAssignments")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();

    if (assignments.length === 0) return [];

    const fullClientIds = new Set<string>();
    const brandIds = new Set<string>();
    const authorizedClientIds = new Set<string>();

    for (const assignment of assignments) {
      authorizedClientIds.add(String(assignment.clientId));
      if (assignment.brandId) {
        brandIds.add(String(assignment.brandId));
      } else {
        fullClientIds.add(String(assignment.clientId));
      }
    }

    const clientsById = new Map<string, any>();
    for (const clientId of authorizedClientIds) {
      const client = await ctx.db.get(clientId as any);
      if (client) clientsById.set(clientId, client);
    }

    const brandsById = new Map<string, any>();
    for (const brandId of brandIds) {
      const brand = await ctx.db.get(brandId as any);
      if (brand) brandsById.set(brandId, brand);
    }

    for (const clientId of fullClientIds) {
      const clientBrands = await ctx.db
        .query("clientBrands")
        .withIndex("by_client", (q) => q.eq("clientId", clientId as any))
        .collect();
      for (const brand of clientBrands)
        brandsById.set(String(brand._id), brand);
    }

    const tasksById = new Map<string, any>();

    for (const clientId of fullClientIds) {
      const ownClientTasks = await collectActiveTasksByIndex(
        ctx,
        (convexStatus) =>
          ctx.db
            .query("tasks")
            .withIndex(
              "by_createdBy_clientId_convexStatus_status",
              (q: any) => {
                const byClient = q
                  .eq("createdBy", userIdStr)
                  .eq("clientId", clientId as any)
                  .eq("convexStatus", convexStatus);
                return args.status
                  ? byClient.eq("status", args.status)
                  : byClient;
              },
            ),
      );
      for (const task of ownClientTasks) tasksById.set(String(task._id), task);

      const externalClientTasks = await collectActiveTasksByIndex(
        ctx,
        (convexStatus) =>
          ctx.db
            .query("tasks")
            .withIndex("by_clientId_source_convexStatus_status", (q: any) => {
              const bySource = q
                .eq("clientId", clientId as any)
                .eq("source", "external")
                .eq("convexStatus", convexStatus);
              return args.status ? bySource.eq("status", args.status) : bySource;
            }),
      );
      for (const task of externalClientTasks)
        tasksById.set(String(task._id), task);
    }

    for (const brandId of brandIds) {
      const ownBrandTasks = await collectActiveTasksByIndex(
        ctx,
        (convexStatus) =>
          ctx.db
            .query("tasks")
            .withIndex(
              "by_createdBy_clientBrandId_convexStatus_status",
              (q: any) => {
                const byBrand = q
                  .eq("createdBy", userIdStr)
                  .eq("clientBrandId", brandId as any)
                  .eq("convexStatus", convexStatus);
                return args.status
                  ? byBrand.eq("status", args.status)
                  : byBrand;
              },
            ),
      );
      for (const task of ownBrandTasks) tasksById.set(String(task._id), task);

      const externalBrandTasks = await collectActiveTasksByIndex(
        ctx,
        (convexStatus) =>
          ctx.db
            .query("tasks")
            .withIndex(
              "by_clientBrandId_source_convexStatus_status",
              (q: any) => {
                const bySource = q
                  .eq("clientBrandId", brandId as any)
                  .eq("source", "external")
                  .eq("convexStatus", convexStatus);
                return args.status
                  ? bySource.eq("status", args.status)
                  : bySource;
              },
            ),
      );
      for (const task of externalBrandTasks)
        tasksById.set(String(task._id), task);
    }

    const readBoardLabel = createBoardLabelReader(ctx);
    const tasksByClient = new Map<string, any[]>();
    const projectsById = new Map<string, any>();
    const creatorInfoById = new Map<
      string,
      { createdByName?: string; createdByEmail?: string }
    >();

    const getCreatorInfo = async (createdBy: unknown) => {
      if (typeof createdBy !== "string" || !createdBy) return {};
      if (creatorInfoById.has(createdBy)) return creatorInfoById.get(createdBy)!;

      const userId = ctx.db.normalizeId("users", createdBy);
      const user = userId
        ? ((await ctx.db.get(userId)) as Record<string, unknown> | null)
        : null;
      const info = {
        createdByName: await getAuthorName(ctx, userId, formatUserName(user) || "Usuario"),
        createdByEmail:
          typeof user?.email === "string" ? user.email.trim() : undefined,
      };
      creatorInfoById.set(createdBy, info);
      return info;
    };

    for (const task of tasksById.values()) {
      if (task.source !== "external" && task.createdBy !== userIdStr) continue;

      const clientId = task.clientId ? String(task.clientId) : null;
      if (!clientId || !clientsById.has(clientId)) continue;

      if (task.clientBrandId) {
        const brand = brandsById.get(String(task.clientBrandId));
        if (!brand?.clientId) continue;

        const hasBrandAccess =
          brandIds.has(String(task.clientBrandId)) ||
          fullClientIds.has(String(brand.clientId));
        if (!hasBrandAccess) continue;
      } else if (!fullClientIds.has(clientId)) {
        continue;
      }

      const taskWithCreator = {
        ...task,
        ...(await getCreatorInfo(task.createdBy)),
        boardLabel: await readBoardLabel(task.subBrandId),
      };

      if (!tasksByClient.has(clientId)) tasksByClient.set(clientId, []);
      tasksByClient.get(clientId)!.push(taskWithCreator);

      if (task.projectId && !projectsById.has(String(task.projectId))) {
        const project = (await ctx.db.get(task.projectId as any)) as any;
        if (project && project.convexStatus !== "deleted") {
          projectsById.set(String(project._id), project);
        }
      }
    }

    return Array.from(clientsById.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((client) => {
        const clientId = String(client._id);
        const tasks = tasksByClient.get(clientId) ?? [];
        const projectsMap = new Map<string, { project: any; tasks: any[] }>();

        for (const task of tasks) {
          const projectKey = task.projectId
            ? String(task.projectId)
            : `task:${task._id}`;
          const project = task.projectId
            ? projectsById.get(String(task.projectId))
            : null;

          if (!projectsMap.has(projectKey)) {
            projectsMap.set(projectKey, {
              project: project ?? {
                _id: projectKey,
                name: "Sin proyecto",
                status: "active",
                createdBy: task.createdBy,
                threadId: task.threadId,
              },
              tasks: [],
            });
          }

          projectsMap.get(projectKey)!.tasks.push(task);
        }

        const brandTaskCounts = new Map<string, number>();
        for (const task of tasks) {
          if (!task.clientBrandId) continue;
          const key = String(task.clientBrandId);
          brandTaskCounts.set(key, (brandTaskCounts.get(key) ?? 0) + 1);
        }

        const brands = Array.from(brandsById.values())
          .filter((brand) => String(brand.clientId) === clientId)
          .sort((a, b) => a.name.localeCompare(b.name));

        const projects = Array.from(projectsMap.values()).sort((a, b) => {
          const aTime = Math.max(...a.tasks.map((task) => task._creationTime));
          const bTime = Math.max(...b.tasks.map((task) => task._creationTime));
          return bTime - aTime;
        });

        return {
          client: {
            _id: client._id,
            name: client.name,
            nomenclature: client.nomenclature,
            corClientId: client.corClientId,
          },
          brands: brands.map((brand) => ({
            _id: brand._id,
            name: brand.name,
            corBrandId: brand.corBrandId,
            taskCount: brandTaskCounts.get(String(brand._id)) ?? 0,
          })),
          taskCount: tasks.length,
          projectCount: projects.length,
          projects,
        };
      });
  },
});
