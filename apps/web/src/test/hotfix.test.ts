import { describe, expect, it } from "vitest";
import { ApiError, errorText } from "../api/kumiro";
import { localeFromLanguages } from "../shared/i18n";

describe("visible error codes", () => {
  it("puts the API code in the message once", () => {
    expect(new ApiError(404, "NOT_FOUND", "Room not found.").message).toBe(
      "Room not found. (NOT_FOUND)",
    );
    expect(new ApiError(401, "SESSION_INVALID", "SESSION_INVALID").message).toBe(
      "SESSION_INVALID",
    );
  });
  it("names the error type for non-API failures", () => {
    const dom = new Error("The object can not be found here.");
    dom.name = "NotFoundError";
    expect(errorText(dom, "Could not create the room.")).toBe(
      "Could not create the room. (NotFoundError: The object can not be found here.)",
    );
    expect(errorText(null, "Fallback")).toBe("Fallback");
  });
});

describe("browser language", () => {
  it("picks Vietnamese and Japanese phones natively so page translation is not needed", () => {
    expect(localeFromLanguages(["vi-VN", "en-US"])).toBe("vi");
    expect(localeFromLanguages(["ja-JP"])).toBe("ja");
    expect(localeFromLanguages(["fr-FR", "en-GB"])).toBe("en");
    expect(localeFromLanguages([])).toBe("en");
    expect(localeFromLanguages(undefined)).toBe("en");
  });
});
