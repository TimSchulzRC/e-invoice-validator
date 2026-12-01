import { z } from "zod";
import { parentSchema, route } from "@/server/http";
import { duplicates } from "@/server/nodes";

const body = z.object({ parentId: parentSchema, names: z.array(z.string().max(500)).max(1000) });

/** Asked before an upload, so the user can choose what happens to files that are already there. */
export const POST = route(async (request, user) => {
  const { parentId, names } = body.parse(await request.json());
  return { names: await duplicates(user.id, parentId, names) };
});
