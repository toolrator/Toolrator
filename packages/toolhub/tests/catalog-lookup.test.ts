import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { CatalogStore } from "../src/catalog/store.js";

describe("CatalogStore lookupSites, forwards, and discovery batch reads", () => {
  test("finds sites by exact name, forward, host/subdomain, and normalized baseUrl", () => {
    const store = new CatalogStore(":memory:");
    try {
      store.upsertSite({
        name: "toolrator-registry/com.example/shop",
        displayName: "Example Shop",
        baseUrl: "https://example.com/mcp",
        source: "registry",
        status: "active",
      });
      store.upsertSite({
        name: "toolrator-registry/com.example/sub",
        displayName: "Example Sub",
        baseUrl: "https://api.example.com/mcp/",
        source: "registry",
        status: "active",
      });
      store.upsertSite({
        name: "toolrator-registry/com.other/nope",
        displayName: "Other",
        baseUrl: "https://notexample.com/mcp",
        source: "registry",
        status: "active",
      });

      // Rename simulates a confirmed claim and creates a forward record.
      store.renameSite("toolrator-registry/com.example/shop", "alice/shop", {
        provider: "developer",
        verified: true,
        managed: true,
      });

      // Lookup by old name follows forward and reports formerNames.
      const byOld = store.lookupSites({
        names: ["toolrator-registry/com.example/shop"],
        includeForwards: true,
      });
      assert.equal(byOld.sites.length, 1);
      assert.equal(byOld.sites[0].name, "alice/shop");
      assert.equal(byOld.forwards["toolrator-registry/com.example/shop"], "alice/shop");
      assert.deepEqual(byOld.formerNames["alice/shop"], ["toolrator-registry/com.example/shop"]);

      // Lookup by host includes subdomain but excludes `notexample.com`.
      const byHost = store.lookupSites({ hosts: ["example.com"], status: "active" });
      assert.deepEqual(
        byHost.sites.map((s) => s.name).sort(),
        ["alice/shop", "toolrator-registry/com.example/sub"],
      );

      // Lookup by normalized baseUrl matches despite trailing slash difference.
      const byUrl = store.lookupSites({
        baseUrls: ["https://api.example.com/mcp", "https://example.com/mcp/"],
        status: "active",
      });
      assert.deepEqual(
        byUrl.sites.map((s) => s.name).sort(),
        ["alice/shop", "toolrator-registry/com.example/sub"],
      );

      // Re-renaming keeps forwards flat (old -> latest) and clears reverse forward.
      store.renameSite("alice/shop", "alice/storefront");
      assert.equal(store.getForward("toolrator-registry/com.example/shop"), "alice/storefront");
      assert.equal(store.getForward("alice/shop"), "alice/storefront");

      // Discovery cache batch read.
      store.putDomainDiscovery({
        domain: "example.com",
        host: "example.com",
        probedAt: "2026-12-19T00:00:00.000Z",
        found: true,
        endpoints: [
          {
            url: "https://example.com/mcp",
            transport: "streamable-http",
            sources: ["server-card-well-known"],
            declaredBy: "https://example.com/.well-known/mcp/server-card.json",
          },
        ],
        otherArtifacts: [],
        ucp: null,
        checks: [],
      });
      const discs = store.getDomainDiscoveries(["example.com", "missing.example"]);
      assert.equal(discs.length, 1);
      assert.equal(discs[0].domain, "example.com");
      assert.equal(discs[0].result.endpoints[0].url, "https://example.com/mcp");
    } finally {
      store.close();
    }
  });
});
