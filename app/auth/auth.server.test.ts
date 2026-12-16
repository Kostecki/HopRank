import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestDb, resetTestDb } from "../../test/helpers/testDb";

const testDb = createTestDb();
vi.mock("~/database/config.server", () => ({ db: testDb }));

const sendMagicLinkEmail = vi.fn();
vi.mock("./email.server", () => ({ sendMagicLinkEmail }));

const { authenticator } = await import("./auth.server");
const { getSession } = await import("./session.server");
const { setPendingRedirect } = await import("./pending-redirect.server");

const APP_URL = process.env.APP_URL as string;
const EMAIL = "a@test.com";

async function authenticate(strategy: "TOTP" | "Untappd", request: Request) {
	try {
		await authenticator.authenticate(strategy, request);
	} catch (thrown) {
		if (thrown instanceof Response) return thrown;
		throw thrown;
	}
	throw new Error("Expected a redirect");
}

const cookiesOf = (response: Response) =>
	response.headers
		.getSetCookie()
		.map((cookie) => cookie.split(";")[0])
		.join("; ");

const sessionUserOf = async (response: Response) =>
	(await getSession(cookiesOf(response))).get("user");

function post(fields: Record<string, string>, cookie = "", base = APP_URL) {
	const body = new FormData();
	for (const [key, value] of Object.entries(fields)) body.append(key, value);
	return new Request(new URL("/auth/login", base), {
		method: "POST",
		body,
		headers: { Cookie: cookie },
	});
}

async function requestCode(base = APP_URL) {
	const response = await authenticate("TOTP", post({ email: EMAIL }, "", base));
	const { code, magicLink } = sendMagicLinkEmail.mock.calls[0][0];
	return { response, code, magicLink, cookie: cookiesOf(response) };
}

beforeEach(() => {
	resetTestDb(testDb);
	sendMagicLinkEmail.mockReset();
});

describe("email login", () => {
	it("logs in with the emailed code", async () => {
		const { response, code, cookie } = await requestCode();
		expect(response.headers.get("Location")).toBe("/auth/totp");
		expect(code).toMatch(/^\d{6}$/);

		const login = await authenticate("TOTP", post({ code }, cookie));
		expect(login.headers.get("Location")).toBe("/sessions");
		expect(await sessionUserOf(login)).toMatchObject({ email: EMAIL });
	});

	it("rejects a wrong code", async () => {
		const { code, cookie } = await requestCode();
		const wrong = code === "000000" ? "111111" : "000000";

		const login = await authenticate("TOTP", post({ code: wrong }, cookie));
		expect(login.headers.get("Location")).toBe("/auth/totp");
		expect(await sessionUserOf(login)).toBeUndefined();
	});

	it("logs in with the magic link, keeping the pending redirect", async () => {
		await setPendingRedirect(EMAIL, "/sessions/1");
		const { magicLink, cookie } = await requestCode();
		expect(new URL(magicLink).searchParams.get("redirect_to")).toBe(
			"/sessions/1",
		);

		const login = await authenticate(
			"TOTP",
			new Request(magicLink, { headers: { Cookie: cookie } }),
		);
		expect(await sessionUserOf(login)).toMatchObject({ email: EMAIL });
	});

	it("builds the magic link from APP_URL, not the request's host", async () => {
		const { magicLink } = await requestCode("https://evil.example");
		expect(new URL(magicLink).origin).toBe(new URL(APP_URL).origin);
		expect(new URL(magicLink).pathname).toBe("/auth/totp");
	});
});

describe("Untappd login", () => {
	const CALLBACK = process.env.UNTAPPD_REDIRECT_URL as string;

	afterEach(() => vi.unstubAllGlobals());

	const start = async () => {
		const response = await authenticate(
			"Untappd",
			new Request(new URL("/auth/untappd", APP_URL)),
		);
		const location = new URL(response.headers.get("Location") as string);
		return { location, cookie: cookiesOf(response) };
	};

	const callback = (state: string, cookie: string) => {
		const url = new URL(CALLBACK);
		url.searchParams.set("code", "abc");
		url.searchParams.set("state", state);
		return new Request(url, { headers: { Cookie: cookie } });
	};

	it("exchanges the code and logs in", async () => {
		const { location, cookie } = await start();
		expect(location.origin).toBe("https://untappd.com");
		expect(location.searchParams.get("redirect_url")).toBe(CALLBACK);

		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				Response.json({ response: { access_token: "token" } }),
			)
			.mockResolvedValueOnce(
				Response.json({
					response: {
						user: {
							id: 7,
							user_name: "beerfan",
							first_name: "Beer",
							last_name: "Fan",
							user_avatar: "https://img.example/a.png",
							settings: { email_address: EMAIL },
						},
					},
				}),
			);
		vi.stubGlobal("fetch", fetchMock);

		const state = location.searchParams.get("state") as string;
		const login = await authenticate("Untappd", callback(state, cookie));
		expect(login.headers.get("Location")).toBe("/sessions");
		expect(await sessionUserOf(login)).toMatchObject({
			email: EMAIL,
			untappd: { id: 7, username: "beerfan", accessToken: "token" },
		});
	});

	it("rejects a callback with the wrong state", async () => {
		const { cookie } = await start();
		await expect(
			authenticator.authenticate("Untappd", callback("wrong", cookie)),
		).rejects.toThrow("untappd_oauth_state_mismatch");
	});
});
