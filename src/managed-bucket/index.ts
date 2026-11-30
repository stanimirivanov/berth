import { managedBucketHost } from "./host.ts";

/** Dedicated managed application. Provider calls require durable reservations and native schedule admission. */
export default managedBucketHost(process.env);
