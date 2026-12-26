/**
 * @anteros/mdb — `mdb` CLI: install and manage MongoDB Community Edition 8.x
 * on Debian and Ubuntu Linux servers.
 *
 * The command tree lives in `lib/cli.ts` (commander); the reusable pieces are
 * exported here for scripts and tests.
 */

export { createProgram, formatPlan } from "./lib/cli";
export { MdbError } from "./lib/errors";
export { MONGO_SERIES, SUPPORTED_SERIES, EDITIONS, parseEdition, parseMongoVersion } from "./lib/versions";
export type { MongoVersion, MongoEdition, MongoSeries } from "./lib/versions";
export {
    CONFIG_ALIASES,
    CONFIG_KEYS,
    canonicalKey,
    DESTINATION_KEYS,
    DESTINATION_PREFIX,
    DESTINATION_TYPES,
    PROJECT_CONFIG_FILE,
    findProjectConfig,
    projectConfigPath,
    SCHEMA_FILE,
    SCHEMA_REF,
    SCHEMA_ID,
    SCHEMA_DRAFT,
    configFormatOf,
    configPath,
    configPathInfo,
    globalConfigPath,
    defaultConfig,
    defaultDestination,
    parseDestinationPath,
    formatConfig,
    getConfigValue,
    parseConfig,
    readConfig,
    setConfigValue,
    writeConfig,
} from "./lib/config";
export type { MdbConfig, ConfigKey, ConfigPathInfo, ConfigPathSource, DestinationConfig, DestinationKey } from "./lib/config";
export { detectPlatform, parseOsRelease, platformFrom } from "./lib/detect";
export type { Platform, OsRelease } from "./lib/detect";
export {
    installPlan,
    uninstallPlan,
    uninstallKept,
    installCommand,
    repoLine,
    keyringPath,
    sourcesListPath,
    writeConfCommand,
    pinCommand,
    firewallCommands,
    perconaRepo,
} from "./lib/install";
export {
    VERSION_RESOURCES,
    versionResources,
    targetSupport,
    assertSupportedTarget,
} from "./lib/resources";
export type { Arch, DistroFamily, MongodbRepo, PerconaRepo, ResourceTarget, TargetSupport, VersionResources } from "./lib/resources";
export type { PlanStep, InstallPlanOptions, UninstallOptions } from "./lib/install";
export {
    MONGOD_CONF_PATH,
    mongodConf,
    createAdminUserCommand,
    shellQuote,
    encryptionBlock,
    encryptionKeyCommand,
} from "./lib/mongodConf";
export { serviceCommand, statusCommand, connectionString } from "./lib/service";
export type { ServiceAction } from "./lib/service";
export {
    BACKUP_ARCHIVE_RE,
    BACKUP_SERVICE,
    BACKUP_TIMER,
    BACKUP_SERVICE_PATH,
    BACKUP_TIMER_PATH,
    BACKUP_ENV_FILE,
    backupArchiveName,
    backupDumpCommand,
    backupExecStart,
    backupInstallSteps,
    backupServiceUnit,
    backupTimerUnit,
    backupUninstallSteps,
    backupUri,
    isHotArchive,
    hotRestorePlan,
    runHotRestore,
    backupTarget,
    backupCredentials,
    isBackupArchive,
    listBackups,
    parseBackupSchedule,
    parseBackupTime,
    restoreBackup,
    restoreCommand,
    resolveArchivePath,
    assertNamespacePattern,
    runBackup,
    selectExpiredArchives,
} from "./lib/backup";
export type { BackupSchedule, BackupScheduleKind, BackupEntry, BackupRunResult, RestoreOptions, RestoreResult } from "./lib/backup";
export { journalPath, recordBackupRun, listBackupRuns, backupSummary, recordRestoreRun, listRestoreRuns } from "./lib/journal";
export {
    SECRET_SERVICE,
    SECRET_NAMES,
    getSecret,
    setSecret,
    deleteSecret,
    listSecrets,
    secretsAvailable,
    backupPasswordFromStore,
    resolveBackupEnv,
    useSecretStore,
    resetSecretStore,
} from "./lib/secrets";
export type { SecretName, SecretStore } from "./lib/secrets";
export type { BackupRunRecord, BackupRunRow, BackupSummary, BackupStatus, RestoreRunRecord, RestoreRunRow } from "./lib/journal";

export {
    replicaSetEnabled,
    defaultReplicaMember,
    replicaMembers,
    replicaInitDocument,
    replicaInitCommand,
    replicaInitScript,
    replicaKeyfileCommand,
    replicaKeyfileStep,
    replicaInitStep,
    REPLICA_MEMBER_RE,
    assertReplicaSetEnabled,
    assertReplicaMember,
    assertRemovableMember,
    replicaAdminAuth,
    replicaCommand,
    replicaStatusScript,
    replicaAddScript,
    replicaRemoveScript,
    replicaStepdownScript,
    replicaStatusCommand,
    replicaAddCommand,
    replicaRemoveCommand,
    replicaStepdownCommand,
    parseReplicaStatus,
} from "./lib/replicaSet";
export type { ReplicaMember, ReplicaCommandOptions, ReplicaStatus, ReplicaStatusMember } from "./lib/replicaSet";

export { psmdbFeatures, psmdbDoc, psmdbSteps, psmdbSummary, authMechanisms, assertPsmdbEdition } from "./lib/psmdb";
export { hotBackupCommand, hotBackupName } from "./lib/backup";

export {
    KEYFILE_BYTES,
    KEYFILE_CHARS,
    ENCRYPTION_KEY_BYTES,
    ENCRYPTION_KEY_CHARS,
    generateKeyfileContent,
    generateEncryptionKeyContent,
    assertKeyfilePath,
    keyfileState,
    keyfileSudoCommand,
    writeKeyfile,
    writeEncryptionKey,
} from "./lib/keyfile";
export type { KeyfileState, KeyfileWriteResult, SecretFileKind } from "./lib/keyfile";

export {
    parseDeployHost,
    deployHosts,
    sshCommand,
    scpCommand,
    deployKeyfilePath,
    deployPlan,
    flattenDeployPlan,
    runDeploy,
} from "./lib/deploy";
export type { DeployHost, DeployHostPlan, DeployPlan, DeployHostResult } from "./lib/deploy";

export { DEFAULT_LOG_LINES, logsCommand } from "./lib/logs";
export type { LogsOptions } from "./lib/logs";
export { shellCommand, shellHost, pingCommand } from "./lib/shell";
export type { ShellOptions } from "./lib/shell";
export { MIN_FREE_KB, runDoctor, doctorOk, execCapture } from "./lib/doctor";
export type { DoctorResult, DoctorStatus, DoctorOptions, DoctorExec, ExecResult } from "./lib/doctor";

export {
    TLS_DEFAULT_DIR,
    TLS_DEFAULT_DAYS,
    TLS_CA_CN,
    TLS_CLIENT_CN,
    tlsPaths,
    assertTlsDir,
    tlsDirWritable,
    tlsDirectory,
    tlsCertFile,
    tlsCaFile,
    tlsHosts,
    tlsCommonName,
    tlsDays,
    subjectAltName,
    stripPort,
    isIpHost,
    assertTlsNotExisting,
    tlsGenerateScript,
    tlsGenerateSteps,
} from "./lib/tls";
export type { TlsPaths, TlsGenerateOptions } from "./lib/tls";

export { configSchema, writeSchema, CONFIG_DESCRIPTIONS } from "./lib/schema";
export type { JsonSchema } from "./lib/schema";

export { PING_TIMEOUT_SECONDS, pingServer, pingLine, waitForPing } from "./lib/status";
export type { PingOptions, PingResult, PingState, WaitOptions } from "./lib/status";

export {
    BUILTIN_ROLES,
    assertUserName,
    assertDatabaseName,
    parseUserRole,
    parseUserRoles,
    generateUserPassword,
    assertNotAdminUser,
    userAdminAuth,
    userCommand,
    createUserScript,
    createUserCommand,
    listUsersScript,
    listUsersCommand,
    dropUserScript,
    dropUserCommand,
    grantRolesScript,
    grantRolesCommand,
    parseUserList,
} from "./lib/users";
export type { UserRole, UserConnection, CreateUserInput, UserRow } from "./lib/users";

export { validateConfig, formatIssues } from "./lib/validate";
export type { ValidationIssue } from "./lib/validate";

export { sameConf, runApply, applySummary } from "./lib/apply";
export type { ApplyAction, ApplyActionStatus, ApplyOptions, ApplyResult } from "./lib/apply";

export { COMPLETION_SHELLS, parseCompletionShell, completionScript } from "./lib/completion";
export type { CompletionShell, CompletionCommand } from "./lib/completion";

export {
    destinationEnabled,
    destinationSettings,
    destinationSettingsAt,
    destinationTarget,
    destinationTargetAt,
    destinationTargets,
    sftpPutCommand,
    sftpArchiveUrl,
    awsUriEncode,
    s3ObjectKey,
    s3ObjectUrl,
    s3SigningKey,
    s3Sign,
    sha256File,
    resolveDestinationSecrets,
    sendArchive,
} from "./lib/destination";
export type {
    DestinationType,
    SftpSettings,
    S3Settings,
    DestinationSettings,
    S3SignInput,
    SendResult,
    SendFailure,
    SendSummary,
    SendOptions,
} from "./lib/destination";
