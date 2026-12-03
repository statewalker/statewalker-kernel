// Lunora builds this app for celld (denoland/celld), the runtime CellB follows: `lunora codegen`
// (run by apps/notes' build) leaves out what celld lacks, such as the admin revocation store.
export default { target: "celld" };
