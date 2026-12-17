"use server";
import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import { assertAdmin } from "@/lib/session";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { Prisma } from "@prisma/client";

const SettingsSchema = z.object({
  company: z.string().min(1).max(120),
  phone: z.string().max(120).default(""),
  email: z.string().max(120).default(""),
  address: z.string().max(200).default(""),
  currency: z.string().min(1).max(10),
  defMin: z.coerce.number().min(0).default(0),
});
export async function updateSettings(input: unknown) {
  await assertAdmin();
  const d = SettingsSchema.parse(input);
  await prisma.settings.upsert({ where: { id: 1 },
    update: { ...d, defMin: new Prisma.Decimal(d.defMin) },
    create: { id: 1, ...d, defMin: new Prisma.Decimal(d.defMin) } });
  revalidatePath("/", "layout");
  return { ok: true as const };
}

export type UserActionResult = { ok: true; login?: string } | { ok: false; error: string };

const NewUser = z.object({
  name: z.string().min(1).max(80),
  email: z.union([z.string().email(), z.literal("")]).default(""),
  password: z.string().min(8).max(100),
  role: z.enum(["admin", "staff"]),
});
export async function createUser(input: unknown): Promise<UserActionResult> {
  await assertAdmin();
  const p = NewUser.safeParse(input);
  if (!p.success) {
    const bad = p.error.issues[0]?.path?.[0];
    if (bad === "password") return { ok: false, error: "Password needs 8 characters or more" };
    if (bad === "email") return { ok: false, error: "This email looks wrong. Leave it empty and a login is made from the name" };
    return { ok: false, error: "Fill in the name and a password of 8 or more characters" };
  }
  const d = p.data;
  let email = d.email.trim().toLowerCase();
  let generated = false;
  if (!email) {
    const base = d.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, ".").replace(/^\.+|\.+$/g, "") || "user";
    email = `${base}@pst.local`;
    let n = 2;
    while (await prisma.user.findUnique({ where: { email } })) { email = `${base}${n}@pst.local`; n++; }
    generated = true;
  } else {
    const exists = await prisma.user.findUnique({ where: { email } });
    if (exists) return { ok: false, error: `${email} already belongs to ${exists.name}. Every login must be unique. Leave the email empty and a login is made from the name` };
  }
  const ctx = await auth.$context;
  const hash = await ctx.password.hash(d.password);
  const id = crypto.randomUUID();
  await prisma.$transaction([
    prisma.user.create({ data: { id, name: d.name.trim(), email, emailVerified: true, role: d.role } }),
    prisma.account.create({ data: { id: crypto.randomUUID(), userId: id, providerId: "credential", accountId: id, password: hash } }),
  ]);
  revalidatePath("/settings");
  return { ok: true as const, login: generated ? email : undefined };
}

export async function setUserRole(userId: string, role: "admin" | "staff"): Promise<UserActionResult> {
  const me = await assertAdmin();
  if (me.id === userId) return { ok: false, error: "Change your own role from another admin account" };
  await prisma.user.update({ where: { id: userId }, data: { role } });
  revalidatePath("/settings");
  return { ok: true as const };
}

export async function resetPassword(userId: string, password: string): Promise<UserActionResult> {
  await assertAdmin();
  if (!password || password.length < 8) return { ok: false, error: "Password needs 8 characters or more" };
  const ctx = await auth.$context;
  const hash = await ctx.password.hash(password);
  await ctx.internalAdapter.updatePassword(userId, hash);
  await prisma.session.deleteMany({ where: { userId } });
  return { ok: true as const };
}

export async function deleteUser(userId: string): Promise<UserActionResult> {
  const me = await assertAdmin();
  if (me.id === userId) return { ok: false, error: "You are signed in with this account" };
  await prisma.user.delete({ where: { id: userId } });
  revalidatePath("/settings");
  return { ok: true as const };
}

export async function dangerReset(mode: "movements" | "all") {
  await assertAdmin();
  if (mode === "movements") {
    await prisma.$transaction([
      prisma.movement.deleteMany({}),
      prisma.$executeRaw`UPDATE "item" SET "stockCached" = "openingQty"`,
    ]);
  } else {
    await prisma.$transaction([prisma.movement.deleteMany({}), prisma.item.deleteMany({})]);
  }
  ["/", "/items", "/movements", "/reports", "/settings"].forEach(p => revalidatePath(p));
  return { ok: true as const };
}
