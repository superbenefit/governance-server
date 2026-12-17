// GET /api/v1/: the API reference, a page that shows openapi.json as browsable
// documentation. It is Scalar's Hono middleware (@scalar/hono-api-reference),
// set up as its documentation shows; the page loads Scalar from its CDN and
// reads /api/v1/openapi.json. /api/ and /api/v1 redirect here. /api without
// a slash never reaches this Worker, whose route is /api/*, so the governance
// site redirects it.

import { Scalar } from "@scalar/hono-api-reference";
import type { Context } from "hono";
import type { ApiEnv } from "./http";
import { openapiRoute } from "./openapi";

/** Where the reference is served. */
export const REFERENCE_PATH = "/api/v1/";

/** The addresses that send people to the reference of the newest version. */
export const REFERENCE_REDIRECTS = ["/api/", "/api/v1"] as const;

/**
 * Scalar's documented theme variables set to the governance site's colours
 * (governance-site src/styles/tokens.css). The site has only a light
 * appearance, so the reference does too.
 */
const SITE_THEME = `
.light-mode {
	--scalar-color-1: #2d2d2d;
	--scalar-color-2: rgb(45 45 45 / 75%);
	--scalar-color-3: rgb(45 45 45 / 55%);
	--scalar-color-accent: #8f3b24;
	--scalar-background-1: #edddc8;
	--scalar-background-2: #f5ede0;
	--scalar-background-3: #e3cfb5;
	--scalar-background-accent: rgb(196 64 26 / 12%);
	--scalar-border-color: rgb(45 45 45 / 15%);
	--scalar-sidebar-background-1: #f5ede0;
	--scalar-sidebar-color-1: #2d2d2d;
	--scalar-sidebar-color-2: rgb(45 45 45 / 75%);
	--scalar-sidebar-color-active: #8f3b24;
	--scalar-sidebar-item-hover-background: rgb(45 45 45 / 6%);
	--scalar-sidebar-item-active-background: rgb(196 64 26 / 12%);
	--scalar-sidebar-border-color: rgb(45 45 45 / 15%);
	--scalar-sidebar-search-background: #edddc8;
	--scalar-sidebar-search-border-color: rgb(45 45 45 / 15%);
	--scalar-sidebar-search-color: rgb(45 45 45 / 55%);
}
`;

/**
 * The page's settings. The server it lists is the address the request came
 * in on, so the code samples and test requests use this server's full address.
 */
export const referenceHandler = Scalar<ApiEnv>((c) => ({
	url: openapiRoute.path,
	servers: [{ url: new URL(c.req.url).origin }],
	pageTitle: "SuperBenefit Governance API",
	favicon: "/favicon.ico",
	theme: "default",
	customCss: SITE_THEME,
	forceDarkModeState: "light",
	hideDarkModeToggle: true,
	telemetry: false,
	hideClientButton: true,
	agent: { disabled: true },
}));

/** Sends /api, /api/ and /api/v1 to the reference. */
export const referenceRedirect = (c: Context<ApiEnv>) => c.redirect(REFERENCE_PATH);
