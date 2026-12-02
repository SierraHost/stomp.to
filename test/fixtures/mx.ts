import type { MxResolver } from "../../src/worker/services/throwaway";

/**
 * Mail-server lookups without the network. *.throwaway-mx.test sends its mail to a throwaway service, and
 * *.selfhosted-mx.test to a home server under a dynamic-DNS name. jesup.k12.ia.us, a school district the list has by
 * mistake, uses Google, as it really does; *.halfhosted-mx.test is listed-style mail split between Google and its own
 * server. Nothing else has mail servers.
 */
export const offlineMx: MxResolver = async (domain) => {
  if (domain.endsWith(".throwaway-mx.test")) return ["mail.tempy.email"];
  if (domain.endsWith(".selfhosted-mx.test")) return ["mail.family.hopto.org"];
  if (domain === "jesup.k12.ia.us") return ["aspmx.l.google.com", "alt1.aspmx.l.google.com"];
  if (domain === "tempy.email") return ["aspmx.l.google.com", "mail.tempy.email"];
  return [];
};
