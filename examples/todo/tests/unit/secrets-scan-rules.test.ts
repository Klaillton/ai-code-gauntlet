import { describe, expect, it } from "vitest";
import { scanContent } from "../../scripts/secrets-scan.js";

/** Secret-shaped strings are assembled at runtime so this file passes secrets-scan itself. */
const sendgrid = (): string => "SG." + "a".repeat(22) + "." + "b".repeat(43);
const withPassword = (password: string, scheme = "postgres"): string =>
  scheme + "://app:" + password + "@db.internal:5432/main";

const rules = (text: string): string[] =>
  scanContent(text, "src/config.ts").map((finding) => finding.rule);

describe("secrets-scan url-credentials", () => {
  it.each([
    withPassword("Sup3rS3cretPw"),
    withPassword("Sup3rS3cretPw", "https"),
    withPassword("Sup3rS3cretPw", "amqps"),
    withPassword("Sup3rS3cretPw", "mongodb+srv"),
  ])("shouldFailOnEmbeddedCredentials %s", (url) => {
    const found = scanContent('const url = "' + url + '";', "src/config.ts");
    expect(found.some((finding) => finding.rule === "url-credentials")).toBe(true);
    expect(found.find((finding) => finding.rule === "url-credentials")?.line).toBe(1);
  });

  it.each([
    withPassword("$" + "{DB_PASSWORD}"),
    withPassword("$DB_PASSWORD"),
    withPassword("<password>"),
    withPassword("{{ db_password }}"),
    withPassword("changeme"),
    "postgres://app@db.internal:5432/main",
    "http://localhost:8080/path",
    "https://example.com:8443/a@b",
    "ssh://git@github.com:22/org/repo.git",
    "git@github.com:org/repo.git",
  ])("shouldIgnoreNonSecretUrl %s", (url) => {
    expect(rules('const url = "' + url + '";')).not.toContain("url-credentials");
  });
});

describe("secrets-scan sendgrid-key", () => {
  it("shouldFailOnASendGridKey", () => {
    const found = scanContent("SENDGRID=" + sendgrid(), "src/mail.ts");
    expect(found.some((finding) => finding.rule === "sendgrid-key")).toBe(true);
  });

  it.each(["SG.short", "SG." + "a".repeat(22), "sg." + "a".repeat(22) + "." + "b".repeat(43)])(
    "shouldIgnoreNonKey %s",
    (text) => {
      expect(rules(text)).not.toContain("sendgrid-key");
    },
  );
});
