import PocketBase from "pocketbase";

// Same-origin: the dev server and the live site both proxy /api to PocketBase.
export const pb = new PocketBase("/");
