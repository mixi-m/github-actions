#!/usr/bin/env zx

import { $, YAML } from "zx";

// CloudFormation の YAML 短縮記法 (!Ref, !Sub, ...) を JSON 形式の組み込み関数に変換する
const scalarTags = ["Base64", "GetAZs", "ImportValue", "Sub", "Transform", "Cidr", "Length", "ToJsonString"];
const collectionTags = [
    "And",
    "Equals",
    "FindInMap",
    "If",
    "Join",
    "Not",
    "Or",
    "Select",
    "Split",
    "Sub",
    "Base64",
    "Cidr",
    "GetAZs",
    "ImportValue",
    "Transform",
    "Length",
    "ToJsonString",
];

const cfnYamlTags = [
    { tag: "!Ref", resolve: (str) => ({ Ref: str }) },
    { tag: "!Condition", resolve: (str) => ({ Condition: str }) },
    {
        tag: "!GetAtt",
        resolve: (str) => {
            const [logicalId, ...rest] = str.split(".");
            return { "Fn::GetAtt": [logicalId, rest.join(".")] };
        },
    },
    {
        tag: "!GetAtt",
        collection: "seq",
        resolve: (seq) => ({ "Fn::GetAtt": seq.toJSON() }),
    },
    ...scalarTags.map((name) => ({ tag: `!${name}`, resolve: (str) => ({ [`Fn::${name}`]: str }) })),
    ...collectionTags.map((name) => ({
        tag: `!${name}`,
        collection: "seq",
        resolve: (seq) => ({ [`Fn::${name}`]: seq.toJSON() }),
    })),
];

/**
 * get-template の TemplateBody をオブジェクトにする
 * JSON でデプロイされた Stack はオブジェクト、YAML でデプロイされた Stack は文字列で返るため、
 * 文字列の場合は YAML としてパースする (そのまま diff に渡すと 1 文字ずつの差分になる)
 * @param {object|string} templateBody
 * @returns {object}
 */
export function parseTemplateBody(templateBody) {
    if (typeof templateBody !== "string") {
        return templateBody;
    }
    // JSON は YAML のサブセットなので、YAML パーサでそのまま読める
    return YAML.parse(templateBody, { customTags: cfnYamlTags });
}

/**
 * CloudFormation 上の Stack Template を取得する
 * @param {string[]} stackNames - 取得対象の Stack 名のリスト
 * @returns {Promise<{cfnStackNames: string[], cfnTemplates: Record<string, object>, cfnStacks: object}>}
 */
export async function getCfnTemplates(stackNames) {
    console.log("##[group]Get CloudFormation Templates");

    try {
        // CFn 上の Stack 一覧を取得
        const cfnStacks = JSON.parse((await $`aws cloudformation list-stacks`).stdout);

        // 削除済みまたはレビュー中のスタックを除外
        const cfnStackNames = cfnStacks.StackSummaries.filter(
            (s) => s.StackStatus !== "DELETE_COMPLETE" && s.StackStatus !== "REVIEW_IN_PROGRESS",
        )
            .map((x) => x.StackName)
            .filter((x) => stackNames.includes(x));

        console.log(`Found ${cfnStackNames.length} existing CloudFormation stacks: ${cfnStackNames.join(", ")}`);

        // 各 Stack の template を取得
        // --template-stage Original を明示することで SAM Transform 含むスタックでも
        // 展開前の未処理テンプレートを取得し、cdk synth 結果との phantom diff を防ぐ
        const cfnTemplates = {};
        for (const stackName of cfnStackNames) {
            const command = await $`aws cloudformation get-template --stack-name ${stackName} --template-stage Original`;
            cfnTemplates[stackName] = parseTemplateBody(JSON.parse(command.stdout).TemplateBody);
            console.log(`Loaded CloudFormation template for stack: ${stackName}`);
        }

        console.log("##[endgroup]");

        return { cfnStackNames, cfnTemplates, cfnStacks };
    } catch (error) {
        console.log("##[endgroup]");
        throw new Error(`Failed to get CloudFormation templates: ${error.message}`);
    }
}

/**
 * CloudFormation 上のスタックリソースを取得する
 * @param {string[]} cfnStackNames - Stack 名のリスト
 * @returns {Promise<Record<string, Record<string, object>>>} Stack 名 -> リソース ID -> リソース情報
 */
export async function getCfnStackResources(cfnStackNames) {
    console.log("##[group]Get CloudFormation Stack Resources");

    try {
        const cfnStackResourcesSummaries = {};

        for (const stackName of cfnStackNames) {
            const listStackResources = await $`aws cloudformation list-stack-resources --stack-name ${stackName}`;
            cfnStackResourcesSummaries[stackName] = {};

            for (const resource of JSON.parse(listStackResources.stdout).StackResourceSummaries) {
                cfnStackResourcesSummaries[stackName][resource.LogicalResourceId] = resource;
            }

            console.log(
                `Loaded ${Object.keys(cfnStackResourcesSummaries[stackName]).length} resources for stack: ${stackName}`,
            );
        }

        console.log("##[endgroup]");

        return cfnStackResourcesSummaries;
    } catch (error) {
        console.log("##[endgroup]");
        throw new Error(`Failed to get CloudFormation stack resources: ${error.message}`);
    }
}
