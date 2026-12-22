import { describe, expect, it } from "@jest/globals";
import type FrontendPlugin from "../../src/index";
import { slsProject } from "../helpers";

describe("the plugin", () => {
    it("is registered", async () => {
        const project = await slsProject("nitro");
        expect(project.pluginManager.plugins[0]).not.toBeNull();
    });

    it("create S3 resources", async () => {
        const project = await slsProject("nitro");
        const plugin = project.pluginManager.plugins[0] as FrontendPlugin;
        await project.pluginManager.spawn("package");
        expect(
            project.service.provider.compiledCloudFormationTemplate.Resources,
        ).toHaveProperty("SiteBucket");
    });
});
