/**
 * The last migration in the 0.95.0 release.  Upgrade tests that apply every migration except one
 * and then that one stop here.  They still prove the one applies to a database that already has
 * the later migrations, the way real installs upgraded, and adding a migration after this release
 * doesn't change what they run.
 */
export const SHIPPED_095 = '0150_elapsed_expiry';
