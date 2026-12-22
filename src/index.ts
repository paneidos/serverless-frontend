import { spawn } from "node:child_process";
import fs, { readdir } from "node:fs/promises";
import * as path from "node:path";
import {
    CloudFormationClient,
    DescribeStackResourcesCommand,
    DescribeStacksCommand,
} from "@aws-sdk/client-cloudformation";
import {
    CloudFrontClient,
    CreateInvalidationCommand,
} from "@aws-sdk/client-cloudfront";
import {
    DeleteObjectsCommand,
    PutObjectCommand,
    paginateListObjectsV2,
    S3Client,
} from "@aws-sdk/client-s3";
import archiver from "archiver";
import { identifyPackageManager } from "identify-package-manager";
import mime from "mime";
import type Serverless from "serverless";
import type { FunctionDefinition } from "serverless";
import type Aws from "serverless/aws";
import type Plugin from "serverless/classes/Plugin";
import {
    type CloudFrontCacheBehavior,
    type CloudFrontCustomOrigin,
    type CloudFrontDistributionConfig,
    CloudFrontFunctions,
    type CloudFrontOrigin,
    type CloudFrontOriginGroup,
    cloudfrontArray,
    ServerFunctionCachePolicyConfig,
    StandardCacheBehaviors,
    StandardOriginGroups,
    StandardOrigins,
} from "./cloudfront";
import { Process } from "./process";
import {
    StandardCacheControl,
    StandardSiteBucket,
    StandardSiteBucketPolicy,
} from "./s3";
import type {
    AwsPlus,
    AwsV2Credentials,
    AwsV3ClientConfig,
    ServerlessPlus,
} from "./types";

type Framework = "vite" | "nitro" | "nuxt" | "tanstack-start";

export type ServerlessOutputs = {
    serviceOutputs: {
        set: (name: string, value: string) => void;
    };
};

type FunctionDefinitionUrl = {
    url?:
        | boolean
        | {
              invokeMode: "BUFFERED" | "RESPONSE_STREAM";
          };
};

interface FrontendConfig {
    buildCommand?: string | string[];
    buildEnvironment?: Record<string, string>;
    framework?: Framework | null;
    ssr?: boolean;
    ssrEnvironment?: Record<string, string>;
    ssrForwardHost?: boolean;
    ssrTimeout?: number;
    ssrMemorySize?: number;
    ssrRuntime?: `nodejs${number}.x`;
    ssrArchitecture: "x86_64" | "arm64";
    ssrProvisionedConcurrency?: number;
    ssrReservedConcurrency?: number;
    ssrTracing?: string;
    streaming?: boolean;
    aliases?: string[] | string;
    certificate?: string;
    cloudfront?: {
        description?: string;
        price_class?: CloudFrontDistributionConfig["PriceClass"];
        ipv6?: boolean;
        enabled?: boolean;
        http?: CloudFrontDistributionConfig["HttpVersion"];
        ssl_version?: Exclude<
            CloudFrontDistributionConfig["ViewerCertificate"],
            undefined
        >["MinimumProtocolVersion"];
        extraCacheBehaviors?: CloudFrontCacheBehavior[];
        extraOrigins?: CloudFrontOrigin[];
        extraOriginGroups?: CloudFrontOriginGroup[];
    };
}

// S3 DeleteObjects accepts at most 1000 keys per request
const S3_DELETE_BATCH_SIZE = 1000;

function dummy() {
    // Do nothing, used to fill undefined methods
}

class FrontendPlugin implements Plugin {
    commands: Plugin.Commands | undefined;
    hooks: Plugin.Hooks;
    serverless: ServerlessPlus & ServerlessOutputs;
    options: Serverless.Options;
    provider: AwsPlus;
    log: Plugin.Logging["log"];
    progress: Plugin.Logging["progress"];
    #awsSdkV3Config: AwsV3ClientConfig | undefined;
    #cloudFormation: CloudFormationClient | undefined;
    #cloudFront: CloudFrontClient | undefined;
    #s3: S3Client | undefined;

    constructor(
        serverless: ServerlessPlus & ServerlessOutputs,
        options: Serverless.Options,
        { log, progress }: Plugin.Logging,
    ) {
        this.serverless = serverless;
        this.options = options;
        this.provider = this.serverless.getProvider("aws");
        this.hooks = {};
        this.log = log ?? {
            info: dummy,
            error: dummy,
        };
        this.progress = progress ?? {
            get: (name: string) => ({
                update: dummy,
                remove: dummy,
            }),
        };
        this.commands = {
            frontend: {
                commands: {
                    addFunctions: { lifecycleEvents: ["addFunctions"] },
                    build: { lifecycleEvents: ["build", "package"] },
                    upload: { lifecycleEvents: ["upload"] },
                    invalidate: { lifecycleEvents: ["invalidate"] },
                },
            },
        };

        this.hooks = {
            "before:package:initialize": () =>
                this.serverless.pluginManager.spawn("frontend:addFunctions"),
            "before:info:info": () =>
                this.serverless.pluginManager.spawn("frontend:addFunctions"),
            "after:aws:info:displayEndpoints": this.addSiteUrl.bind(this),
            "before:package:finalize": this.addResources.bind(this),
            "before:remove:remove": this.emptySiteBucket.bind(this),
            "before:package:createDeploymentArtifacts": () =>
                this.serverless.pluginManager.spawn("frontend:build"),
            "before:package:function:package": () =>
                this.serverless.pluginManager.spawn("frontend:build"),
            "before:deploy:deploy": this.preUploadAssets.bind(this),
            "after:deploy:deploy": () =>
                this.serverless.pluginManager.spawn("frontend:upload"),
            "frontend:addFunctions:addFunctions": this.addFunctions.bind(this),
            "frontend:build:build": this.build.bind(this),
            "frontend:build:package": this.packageFunctions.bind(this),
            "frontend:upload:upload": this.uploadAssets.bind(this),
            "frontend:invalidate:invalidate":
                this.createInvalidation.bind(this),
        };
    }

    get customConfig(): FrontendConfig {
        this.serverless.service.custom ??= {};
        this.serverless.service.custom.frontend ??= {};
        return this.serverless.service.custom.frontend;
    }

    #getAwsSdkV3Config(): AwsV3ClientConfig {
        if (this.provider.getAwsSdkV3Config) {
            return this.provider.getAwsSdkV3Config();
        }

        if (this.#awsSdkV3Config == null) {
            const sdk = this.provider.sdk;
            if (!sdk) {
                throw new Error(
                    "Serverless provider exposes neither getAwsSdkV3Config nor an AWS SDK v2 instance",
                );
            }
            let credentials: AwsV2Credentials | null = null;
            const getCredentials = async () => {
                credentials =
                    credentials ??
                    (await sdk.config.credentialProvider.resolvePromise());
                return {
                    accessKeyId: credentials.accessKeyId,
                    secretAccessKey: credentials.secretAccessKey,
                    sessionToken: credentials.sessionToken, // undefined for long-term keys
                    expiration: credentials.expireTime ?? undefined, // Date → triggers v3 refresh
                };
            };

            this.#awsSdkV3Config = {
                region: this.provider.getRegion(),
                maxAttempts: 5,
                retryMode: "standard",
                credentials: getCredentials,
            };
        }
        return this.#awsSdkV3Config;
    }

    get #cloudFormationClient(): CloudFormationClient {
        this.#cloudFormation ??= new CloudFormationClient(
            this.#getAwsSdkV3Config(),
        );
        return this.#cloudFormation;
    }

    get #cloudFrontClient(): CloudFrontClient {
        this.#cloudFront ??= new CloudFrontClient(this.#getAwsSdkV3Config());
        return this.#cloudFront;
    }

    get #s3Client(): S3Client {
        this.#s3 ??= new S3Client(this.#getAwsSdkV3Config());
        return this.#s3;
    }

    async #getStackResourceId(logicalId: string): Promise<string | undefined> {
        const result = await this.#cloudFormationClient.send(
            new DescribeStackResourcesCommand({
                StackName: this.provider.naming.getStackName(),
            }),
        );
        return result.StackResources?.find(
            (resource) => resource.LogicalResourceId === logicalId,
        )?.PhysicalResourceId;
    }

    async #hasFile(name: string): Promise<boolean> {
        try {
            const stat = await fs.stat(name);
            return stat.isFile();
        } catch (err) {
            if (!String(err).includes("ENOENT")) {
                console.error(err);
            }
            return false;
        }
    }

    #hasSSR(framework: Framework | null): boolean {
        switch (framework) {
            case "nuxt":
            case "nitro":
            case "tanstack-start":
                return true;
            case "vite":
            case null:
                return false;
            default:
                throw new Error(
                    `Don't know whether framework '${framework}' has SSR.`,
                );
        }
    }

    async detectFramework(): Promise<Framework | null> {
        if (this.customConfig.framework !== undefined) {
            return this.customConfig.framework;
        }

        const hasNuxtConfig = await this.#hasFile("nuxt.config.ts");

        const packageJson = JSON.parse(
            await fs.readFile("package.json", "utf8"),
        );
        this.log.info(JSON.stringify(packageJson, null, 2));
        if ("@tanstack/react-start" in packageJson.dependencies) {
            this.log.info("Detected TanStack Start");
            this.customConfig.framework = "tanstack-start";
        } else if ("nuxt" in packageJson.dependencies || hasNuxtConfig) {
            this.log.info("Detected Nuxt");
            this.customConfig.framework = "nuxt";
        } else if ("nitro" in packageJson.dependencies) {
            this.log.info("Detected Nitro-based frontend");
            this.customConfig.framework = "nitro";
        } else if (
            "vite" in packageJson.dependencies ||
            "vite" in packageJson.devDependencies
        ) {
            this.log.info("Detected Vite-based frontend");
            this.customConfig.framework = "vite";
        } else {
            this.customConfig.framework = null;
        }

        return this.customConfig.framework;
    }

    async getStackOutputs(
        throwWhenMissing: boolean = true,
    ): Promise<Record<string, string>> {
        const stackName = this.provider.naming.getStackName();
        try {
            const result = await this.#cloudFormationClient.send(
                new DescribeStacksCommand({ StackName: stackName }),
            );
            const outputs = result.Stacks?.[0]?.Outputs ?? [];
            return Object.fromEntries(
                outputs.map((output) => [
                    output.OutputKey ?? "",
                    output.OutputValue ?? "",
                ]),
            );
        } catch (e) {
            // CloudFormation reports a missing stack as a ValidationError
            if (
                !throwWhenMissing &&
                e instanceof Error &&
                e.name === "ValidationError"
            ) {
                return {};
            }
            throw e;
        }
    }

    addResource(logicalId: string, config: Aws.CloudFormationResource) {
        this.serverless.service.provider.compiledCloudFormationTemplate.Resources[
            logicalId
        ] = config;
    }

    addOutput(logicalId: string, config: Aws.Output) {
        this.serverless.service.provider.compiledCloudFormationTemplate.Outputs ||=
            {};
        this.serverless.service.provider.compiledCloudFormationTemplate.Outputs[
            logicalId
        ] = config;
    }

    async addSiteUrl() {
        const framework = await this.detectFramework();
        if (framework == null) {
            return;
        }
        const outputs = await this.getStackOutputs();
        if (outputs.SiteURL !== undefined) {
            this.serverless.serviceOutputs.set("site", outputs.SiteURL);
        }
    }

    packageManagerRunCommand(script: string) {
        const packageManager = identifyPackageManager(true);
        switch (packageManager) {
            case "yarn-berry":
            case "yarn-classic":
                return ["yarn", "run", script];
            case "pnpm":
                return ["pnpm", "run", script];
            case "npm":
                return ["npm", "run", script];
            case "bun":
                return ["bun", "run", script];
            case "unknown":
                throw new Error(
                    "Unknown package manager, specify build command manually",
                );
        }
    }

    async buildCommand(): Promise<string | string[]> {
        if (this.customConfig.buildCommand !== undefined) {
            return this.customConfig.buildCommand;
        }

        const framework = await this.detectFramework();

        switch (framework) {
            case "tanstack-start":
            case "nuxt":
            case "nitro":
            case "vite":
                return this.packageManagerRunCommand("build");
        }

        throw new Error(
            `Unknown build command for ${framework}, specify build command manually`,
        );
    }

    async frameworkBuildEnvironment(): Promise<Record<string, string>> {
        const framework = await this.detectFramework();

        switch (framework) {
            case "tanstack-start":
            case "nuxt":
            case "nitro":
                return {
                    NITRO_PRESET: "aws-lambda",
                    SERVER_PRESET: "aws-lambda",
                };
        }

        return {};
    }

    async #isStreaming(): Promise<boolean> {
        switch (await this.detectFramework()) {
            case "nitro":
            case "nuxt":
            case "tanstack-start":
                {
                    try {
                        const nitroJson = JSON.parse(
                            await fs.readFile(".output/nitro.json", {
                                encoding: "utf-8",
                            }),
                        );
                        const streaming: boolean | undefined =
                            nitroJson?.config?.awsLambda?.streaming;
                        if (streaming == null) {
                            this.log.error(
                                "Unable to detect streaming support from .output/nitro.json, assuming disabled.",
                            );
                        }
                        return streaming ?? false;
                    } catch (e) {
                        this.log.error(
                            `Error reading .output/nitro.json: ${e}`,
                        );
                        this.log.error(
                            "Unable to detect streaming support from .output/nitro.json, assuming disabled.",
                        );
                    }
                }
                break;
        }
        return false;
    }

    async build() {
        const buildProgress = this.progress.get("build");
        buildProgress.update("Building frontend");
        let command = await this.buildCommand();
        if (typeof command === "string") {
            command = command.split(" ");
            buildProgress.update(`Building frontend: ${command}`);
        } else {
            buildProgress.update(`Building frontend: ${command.join(" ")}`);
        }
        const cmd = command.shift();
        if (cmd === undefined) {
            throw new Error("No build command given");
        }
        const customEnv = this.customConfig.buildEnvironment ?? {};
        const env = {
            ...process.env,
            ...(await this.frameworkBuildEnvironment()),
            ...customEnv,
        };
        const buildProcess = new Process(spawn(cmd, command, { env }));
        const exitCode = await buildProcess.exitCode;
        buildProgress.remove();
        if (exitCode !== 0) {
            this.log.error(buildProcess.stdout);
            this.log.error(buildProcess.stderr);
            throw new Error(`Build exited with code ${exitCode}`);
        }

        const streaming = await this.#isStreaming();
        if (streaming && this.customConfig.streaming === false) {
            this.log.warning(
                "Streaming is enabled in the build, but disabled in the plugin configuration.",
            );
        }
        if (this.customConfig.streaming ?? streaming) {
            const server: FunctionDefinition & FunctionDefinitionUrl =
                this.serverless.service.functions.server;
            server.url = {
                invokeMode: "RESPONSE_STREAM",
            };
        }
    }

    async addBucketResources() {
        this.addResource("SiteBucket", {
            Type: "AWS::S3::Bucket",
            Properties: StandardSiteBucket,
        });
        this.addResource("SiteBucketPolicy", {
            Type: "AWS::S3::BucketPolicy",
            Properties: StandardSiteBucketPolicy,
        });
        this.addOutput("SiteBucketName", {
            Description: "Name of the site bucket",
            Value: { Ref: "SiteBucket" },
        });
    }

    async addCloudFrontResources() {
        this.addResource("SiteOriginAccessControl", {
            Type: "AWS::CloudFront::OriginAccessControl",
            Properties: {
                OriginAccessControlConfig: {
                    Description: {
                        //biome-ignore lint/suspicious/noTemplateCurlyInString: CloudFormation
                        "Fn::Sub": "Used by ${AWS::StackName}-${AWS::Region}",
                    },
                    Name: {
                        //biome-ignore lint/suspicious/noTemplateCurlyInString: CloudFormation
                        "Fn::Sub": "${AWS::StackName}-${AWS::Region}",
                    },
                    OriginAccessControlOriginType: "s3",
                    SigningBehavior: "always",
                    SigningProtocol: "sigv4",
                },
            },
        });
        const config = this.customConfig.cloudfront ?? {};
        const distributionConfig: Partial<CloudFrontDistributionConfig> = {
            Enabled: config.enabled ?? true,
            HttpVersion: config.http ?? "http2and3",
            PriceClass: config.price_class ?? "PriceClass_100",
            IPV6Enabled: config.ipv6 ?? true,
            Comment: config.description,
        };
        const aliases = this.customConfig.aliases;
        const certificate = this.customConfig.certificate;
        if (
            aliases &&
            aliases !== "null" &&
            certificate &&
            certificate !== "null"
        ) {
            if (typeof aliases === "string") {
                distributionConfig.Aliases = aliases.split(",");
            } else {
                distributionConfig.Aliases = aliases;
            }
            distributionConfig.ViewerCertificate = {
                AcmCertificateArn: certificate,
                MinimumProtocolVersion: config.ssl_version ?? "TLSv1.2_2021",
                SslSupportMethod: "sni-only",
            };
        }

        const framework = await this.detectFramework();
        switch (framework) {
            case "nuxt":
            case "nitro":
            case "tanstack-start": {
                const serverFunction: CloudFrontCustomOrigin = JSON.parse(
                    JSON.stringify(StandardOrigins.serverFunction),
                );
                if (this.customConfig.ssrTimeout) {
                    serverFunction.CustomOriginConfig.OriginReadTimeout =
                        this.customConfig.ssrTimeout;
                }
                distributionConfig.Origins = [
                    StandardOrigins.staticFiles,
                    serverFunction,
                ];
                distributionConfig.OriginGroups = cloudfrontArray([
                    StandardOriginGroups.staticFilesSSR,
                ]);
                distributionConfig.DefaultCacheBehavior =
                    StandardCacheBehaviors.serverFunction;
                distributionConfig.CacheBehaviors = [];
                const publicDirectory = ".output/public";
                const files = await readdir(
                    path.join(this.serverless.serviceDir, publicDirectory),
                    {
                        withFileTypes: true,
                    },
                );
                for (const file of files) {
                    if (file.isFile() || file.isDirectory()) {
                        distributionConfig.CacheBehaviors.push({
                            PathPattern:
                                file.name + (file.isDirectory() ? "/*" : ""),
                            ...StandardCacheBehaviors.staticFilesSSR,
                        });
                    }
                }
                break;
            }
            case "vite":
                distributionConfig.DefaultRootObject = "index.html";
                distributionConfig.Origins = [
                    StandardOrigins.staticFiles,
                    StandardOrigins.staticFilesFallback,
                ];
                distributionConfig.OriginGroups = cloudfrontArray([
                    StandardOriginGroups.staticFilesSPA,
                ]);
                distributionConfig.DefaultCacheBehavior =
                    StandardCacheBehaviors.staticFilesSPA;
                break;
        }
        {
            const cloudfrontConfig = this.customConfig.cloudfront;
            if (cloudfrontConfig != null) {
                if (cloudfrontConfig.extraOrigins != null) {
                    distributionConfig.Origins = (
                        distributionConfig.Origins ?? []
                    ).concat(cloudfrontConfig.extraOrigins);
                }
                if (cloudfrontConfig.extraOriginGroups != null) {
                    const newGroups = (
                        distributionConfig.OriginGroups?.Items ?? []
                    ).concat(cloudfrontConfig.extraOriginGroups);
                    distributionConfig.OriginGroups =
                        cloudfrontArray(newGroups);
                }
                if (cloudfrontConfig.extraCacheBehaviors != null) {
                    distributionConfig.CacheBehaviors = (
                        distributionConfig.CacheBehaviors ?? []
                    ).concat(cloudfrontConfig.extraCacheBehaviors);
                }
            }
        }
        if (this.#hasSSR(framework) || this.customConfig.ssr) {
            this.addResource("SiteSSRCachePolicy", {
                Type: "AWS::CloudFront::CachePolicy",
                Properties: {
                    CachePolicyConfig: ServerFunctionCachePolicyConfig,
                },
            });
            if (this.customConfig.ssrForwardHost ?? true) {
                this.addResource("SSRForwardHost", {
                    Type: "AWS::CloudFront::Function",
                    Properties: CloudFrontFunctions.forwardHostHeader,
                });
                [
                    distributionConfig.DefaultCacheBehavior,
                    ...(distributionConfig.CacheBehaviors ?? []),
                ]
                    .filter((x) => x != null)
                    .forEach((cacheBehavior) => {
                        if (
                            cacheBehavior.TargetOriginId ===
                                StandardOrigins.serverFunction.Id ||
                            cacheBehavior.TargetOriginId ===
                                StandardOriginGroups.staticFilesSSR.Id
                        ) {
                            cacheBehavior.FunctionAssociations = [
                                {
                                    EventType: "viewer-request",
                                    FunctionARN: {
                                        "Fn::GetAtt": [
                                            "SSRForwardHost",
                                            "FunctionARN",
                                        ],
                                    },
                                },
                            ];
                        }
                    });
            }
        }
        this.addResource("SiteDistribution", {
            Type: "AWS::CloudFront::Distribution",
            Properties: {
                DistributionConfig: distributionConfig,
            },
        });
        this.addOutput("SiteCloudFrontDomain", {
            Description: "URL of the CloudFront distribution",
            Value: { "Fn::GetAtt": ["SiteDistribution", "DomainName"] },
        });
        this.addOutput("SiteURL", {
            Description: "URL of the CloudFront distribution",
            //biome-ignore lint/suspicious/noTemplateCurlyInString: CloudFormation
            Value: { "Fn::Sub": "https://${SiteDistribution.DomainName}" },
        });
    }

    async addResources() {
        await this.addBucketResources();
        await this.addCloudFrontResources();
    }

    async addNitroFunction() {
        const service = this.serverless.service.service;
        const stage = this.provider.getStage();
        const functions = {
            server: {
                name: `${service}-${stage}-server`,
                handler: "server/index.handler",
                timeout: this.customConfig.ssrTimeout ?? 30,
                memorySize: this.customConfig.ssrMemorySize ?? 1024,
                runtime: this.customConfig.ssrRuntime,
                architecture: this.customConfig.ssrArchitecture,
                provisionedConcurrency:
                    this.customConfig.ssrProvisionedConcurrency,
                reservedConcurrency: this.customConfig.ssrReservedConcurrency,
                tracing: this.customConfig.ssrTracing,
                events: [],
                url: true,
                environment: this.customConfig.ssrEnvironment,
                package: {
                    individually: true,
                    artifact: path.join(
                        this.serverless.serviceDir,
                        ".serverless/frontend-function.zip",
                    ),
                },
            },
        };

        this.serverless.service.functions.server = functions.server;
    }

    async addFunctions() {
        switch (await this.detectFramework()) {
            case "tanstack-start":
            case "nuxt":
            case "nitro":
                await this.addNitroFunction();
        }
    }

    async packageFunction(
        file: string,
        cwd: string,
        pattern: string | string[] = ["*", "**/*"],
    ) {
        const archive = archiver("zip", {});
        const fd = await fs.open(
            path.join(this.serverless.serviceDir, file),
            "w",
        );
        const output = fd.createWriteStream();
        const promise = new Promise((resolve, reject) => {
            output.on("close", () => {
                resolve(true);
            });
            archive.on("error", reject);
        });
        archive.pipe(output);
        for (const patternElement of pattern) {
            archive.glob(patternElement, { cwd, dot: true });
        }
        await archive.finalize();
        await promise;
    }

    async packageFunctions() {
        const packageProgress = this.progress.get("package-functions");
        packageProgress.update("Packaging functions");
        switch (await this.detectFramework()) {
            case "tanstack-start":
            case "nuxt":
            case "nitro":
                await this.packageFunction(
                    ".serverless/frontend-function.zip",
                    ".output",
                );
        }
        packageProgress.remove();
    }

    async preUploadAssets() {
        // Upload the assets before uploading the SSR function, so that visitors don't see a broken site
        const framework = await this.detectFramework();
        if (this.#hasSSR(framework)) {
            const outputs = await this.getStackOutputs(false);
            if (!("SiteBucketName" in outputs)) {
                // Initial deploy doesn't have the bucket/output yet
                this.log.info(
                    "SiteBucketName output not found, skipping asset upload",
                );
                return;
            }
            await this.serverless.pluginManager.spawn("frontend:upload");
        }
    }

    async uploadAssets() {
        const outputs = await this.getStackOutputs();
        if (!("SiteBucketName" in outputs)) {
            throw new Error("SiteBucketName output not found");
        }

        const bucketName = outputs.SiteBucketName;
        const uploadProgress = this.progress.get("upload");
        uploadProgress.update("Uploading frontend");
        const framework = await this.detectFramework();

        const directory =
            framework === "nitro" ||
            framework === "tanstack-start" ||
            framework === "nuxt"
                ? ".output/public"
                : this.customConfig.ssr
                  ? "dist/client"
                  : "dist";
        const immutableAssets =
            framework === "nuxt"
                ? /^_nuxt\//
                : framework === "tanstack-start"
                  ? /^assets\//
                  : framework === "nitro" || framework === "vite"
                    ? /^assets\//
                    : /^$/;
        const fullDirectory = path.join(this.serverless.serviceDir, directory);
        const prefix = fullDirectory + path.sep;
        const files = await fs.readdir(fullDirectory, {
            recursive: true,
            withFileTypes: true,
        });
        const cacheControls = StandardCacheControl;
        for (const file of files) {
            if (!file.isFile()) {
                continue;
            }
            const fullPath = `${file.parentPath}/${file.name}`;
            if (!fullPath.startsWith(prefix)) {
                console.warn(
                    "Skipping file outside of the directory:",
                    fullPath,
                );
                continue;
            }
            const baseKey = fullPath.substring(prefix.length);
            const targetKey = baseKey;
            const cacheControl = baseKey.match(immutableAssets)
                ? cacheControls.immutable
                : cacheControls.normal;
            const params = {
                Body: await fs.readFile(fullPath),
                Bucket: bucketName,
                Key: targetKey,
                CacheControl: cacheControl,
                ContentType: mime.getType(fullPath) ?? undefined,
            };
            await this.#s3Client.send(new PutObjectCommand(params));
        }
        uploadProgress.remove();
    }

    async createInvalidation() {
        const invalidateProgress = this.progress.get("invalidate");
        invalidateProgress.update("Creating invalidation");
        const distributionId =
            await this.#getStackResourceId("SiteDistribution");
        if (distributionId != null) {
            await this.#cloudFrontClient.send(
                new CreateInvalidationCommand({
                    DistributionId: distributionId,
                    InvalidationBatch: {
                        CallerReference: new Date().toISOString(),
                        Paths: {
                            Quantity: 1,
                            Items: ["/*"],
                        },
                    },
                }),
            );
        }
        invalidateProgress.remove();
    }

    async listObjectsV2(bucketName: string): Promise<Array<{ Key: string }>> {
        const objects: Array<{ Key: string }> = [];
        try {
            const pages = paginateListObjectsV2(
                { client: this.#s3Client },
                { Bucket: bucketName, Prefix: "" },
            );
            for await (const page of pages) {
                for (const object of page.Contents ?? []) {
                    if (object.Key != null) {
                        objects.push({ Key: object.Key });
                    }
                }
            }
        } catch (err) {
            if (err instanceof Error && err.name === "AccessDenied") {
                throw new this.serverless.classes.Error(
                    "Could not list objects in the deployment bucket. Make sure you have sufficient permissions to access it. [AWS_S3_LIST_OBJECTS_V2_ACCESS_DENIED]",
                );
            }
            throw err;
        }
        return objects;
    }

    async listObjects(bucketName: string) {
        return this.listObjectsV2(bucketName);
    }

    async deleteObjects(bucketName: string) {
        const objectsInBucket = await this.listObjects(bucketName);
        for (
            let start = 0;
            start < objectsInBucket.length;
            start += S3_DELETE_BATCH_SIZE
        ) {
            const data = await this.#s3Client.send(
                new DeleteObjectsCommand({
                    Bucket: bucketName,
                    Delete: {
                        Objects: objectsInBucket.slice(
                            start,
                            start + S3_DELETE_BATCH_SIZE,
                        ),
                    },
                }),
            );
            if (data?.Errors?.length) {
                const firstErrorCode = data.Errors[0].Code;

                if (firstErrorCode === "AccessDenied") {
                    throw new this.serverless.classes.Error(
                        `Could not empty the S3 deployment bucket (${bucketName}). Make sure that you have permissions that allow S3 objects deletion. First encountered S3 error code: ${firstErrorCode} [CANNOT_DELETE_S3_OBJECTS_ACCESS_DENIED]`,
                    );
                }

                throw new this.serverless.classes.Error(
                    `Could not empty the S3 deployment bucket (${bucketName}). First encountered S3 error code: ${firstErrorCode} [CANNOT_DELETE_S3_OBJECTS_GENERIC]`,
                );
            }
        }
    }

    async emptySiteBucket() {
        const bucketName = await this.#getStackResourceId("SiteBucket");
        if (bucketName != null) {
            await this.deleteObjects(bucketName);
        } else {
            this.log.info(
                "Site S3 bucket not found. Skipping S3 bucket objects removal",
            );
        }
    }
}

export default FrontendPlugin;
