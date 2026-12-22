import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import {
    DeleteObjectsCommand,
    ListObjectsV2Command,
    S3Client,
} from "@aws-sdk/client-s3";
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
    it("lists objects across pages", async () => {
        const send = jest
            .spyOn(S3Client.prototype, "send")
            .mockResolvedValueOnce({
                Contents: [{ Key: "skaro.html" }],
                IsTruncated: true,
                NextContinuationToken: "page-2",
            } as never)
            .mockResolvedValueOnce({
                Contents: [{ Key: "trenzalore.html" }],
                IsTruncated: false,
            } as never);
        await expect(
            (await plugin()).listObjectsV2("torchwood"),
        ).resolves.toEqual([{ Key: "skaro.html" }, { Key: "trenzalore.html" }]);
        const secondInput = (send.mock.calls[1][0] as ListObjectsV2Command)
            .input;
        expect(secondInput.ContinuationToken).toBe("page-2");
    });

    it("deletes objects in batches of 1000", async () => {
        const keys = Array.from({ length: 1001 }, (_, i) => ({
            Key: `leadworth-${i}.html`,
        }));
        const send = jest
            .spyOn(S3Client.prototype, "send")
            .mockImplementation((async (command: unknown) =>
                command instanceof ListObjectsV2Command
                    ? { Contents: keys, IsTruncated: false }
                    : {}) as never);
        await (await plugin()).deleteObjects("torchwood");
        const batchSizes = send.mock.calls
            .map(([command]) => command)
            .filter((command) => command instanceof DeleteObjectsCommand)
            .map(
                (command) =>
                    (command as DeleteObjectsCommand).input.Delete?.Objects
                        ?.length,
            );
        expect(batchSizes).toEqual([1000, 1]);
    });
});
