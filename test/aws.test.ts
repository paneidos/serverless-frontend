import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { S3Client } from "@aws-sdk/client-s3";
import { afterEach, describe, expect, it, jest } from "@jest/globals";
import FrontendPlugin from "../src/index";
import { slsProject } from "./helpers";

function awsError(name: string): Error {
    const error = new Error(name);
    error.name = name;
    return error;
}

async function plugin(): Promise<FrontendPlugin> {
    const project = await slsProject("nitro");
    const found = project.pluginManager.plugins.find(
        (candidate) => candidate instanceof FrontendPlugin,
    );
    if (!(found instanceof FrontendPlugin)) {
        throw new Error("FrontendPlugin is not registered");
    }
    return found;
}

describe("AWS SDK v3 calls", () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    it("treats a missing stack as having no outputs", async () => {
        jest.spyOn(CloudFormationClient.prototype, "send").mockRejectedValue(
            awsError("ValidationError") as never,
        );
        await expect((await plugin()).getStackOutputs(false)).resolves.toEqual(
            {},
        );
    });

    it("maps stack outputs to a record", async () => {
        jest.spyOn(CloudFormationClient.prototype, "send").mockResolvedValue({
            Stacks: [
                {
                    Outputs: [
                        { OutputKey: "SiteUrl", OutputValue: "gallifrey" },
                    ],
                },
            ],
        } as never);
        await expect((await plugin()).getStackOutputs()).resolves.toEqual({
            SiteUrl: "gallifrey",
        });
    });

    it("lists an empty bucket as no objects", async () => {
        jest.spyOn(S3Client.prototype, "send").mockResolvedValue({} as never);
        await expect(
            (await plugin()).listObjectsV2("torchwood"),
        ).resolves.toEqual([]);
    });

    it("reports access denied when listing objects", async () => {
        jest.spyOn(S3Client.prototype, "send").mockRejectedValue(
            awsError("AccessDenied") as never,
        );
        await expect(
            (await plugin()).listObjectsV2("torchwood"),
        ).rejects.toThrow("AWS_S3_LIST_OBJECTS_V2_ACCESS_DENIED");
    });
});
