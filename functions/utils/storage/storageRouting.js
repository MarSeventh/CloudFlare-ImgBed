// Bucket 在管理界面和索引中归属 Hugging Face，对象操作走 S3。
export function usesS3Storage(metadata) {
    return metadata?.Channel === 'S3' || (metadata?.Channel === 'HuggingFace' && !metadata.HfFilePath && !!metadata.S3FileKey);
}

export function hfBucketAsS3(channel) {
    const [namespace, bucketName] = channel.repo.split('/');
    return {
        name: channel.name,
        endpoint: `https://${namespace}.s3.hf.co`,
        bucketName,
        pathStyle: true,
        accessKeyId: channel.accessKeyId,
        secretAccessKey: channel.secretAccessKey,
    };
}
