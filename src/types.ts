import type {
    AwsCredentialIdentity,
    AwsCredentialIdentityProvider,
} from "@aws-sdk/types";
import type Serverless from "serverless";
import type Aws from "serverless/aws";

// Shape of AWS SDK v2 `AWS.Credentials`, as resolved by serverless 3 / osls 3.
export type AwsV2Credentials = {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
    expireTime?: Date | null;
};

// Options shared by every AWS SDK v3 client config that we pass on.
export type AwsV3ClientConfig = {
    region?: string;
    maxAttempts?: number;
    retryMode?: string;
    credentials?: AwsCredentialIdentity | AwsCredentialIdentityProvider;
};

export type AwsPlus = Aws & {
    // osls 4 only
    getAwsSdkV3Config?: () => AwsV3ClientConfig;
    // serverless 3 / osls 3: the AWS SDK v2 module
    sdk?: {
        config: {
            credentialProvider: {
                resolvePromise: () => Promise<AwsV2Credentials>;
            };
        };
    };
};

// Our overload comes first so getProvider("aws") resolves to AwsPlus.
export type ServerlessPlus = {
    getProvider(name: "aws"): AwsPlus;
} & Serverless;
