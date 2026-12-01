import { z } from "zod";
import { HttpError, parentSchema, route } from "@/server/http";
import { duplicateModes, upload } from "@/server/nodes";

const modeSchema = z.enum(duplicateModes).default("keep");

export const POST = route(async (request, user) => {
  const form = await request.formData();
  const file = form.get("file");
  if (!(file instanceof File)) throw new HttpError(400, "Keine Datei");
  return upload(user.id, parentSchema.parse(form.get("parentId") || null), file, modeSchema.parse(form.get("duplicate") ?? undefined));
});
