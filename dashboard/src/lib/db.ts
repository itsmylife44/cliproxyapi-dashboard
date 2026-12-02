import "server-only";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";
import { env } from "@/lib/env";
import { processSingleton } from "@/lib/process-singleton";

export const prisma = processSingleton(
  "prisma",
  () =>
    new PrismaClient({
      adapter: new PrismaPg({ connectionString: env.DATABASE_URL }),
      log: env.NODE_ENV === "development" ? ["error", "warn"] : ["error"],
    })
);
