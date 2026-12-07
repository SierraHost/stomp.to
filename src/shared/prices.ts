/**
 * A plan's price as the site says it, from config: whole dollars without cents ("$20", "$1,200"), anything else with
 * them ("$0.75", "$2.50"). Prices come from settings that allow cents (AGENCY_EXTRA_CLIENT_USD "0.75"), so copy never
 * builds "$" + a number itself.
 */
export function dollars(usd: number): string {
  const whole = Number.isInteger(Math.round(usd * 100) / 100);
  return usd.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 });
}
