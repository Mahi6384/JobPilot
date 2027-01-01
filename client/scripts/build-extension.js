import AdmZip from "adm-zip";
import path from "path";

const zip = new AdmZip();
const extensionFolder = path.resolve(process.cwd(), "../extension");
const outputFile = path.resolve(process.cwd(), "public/JobPilot-Extension.zip");

try {
  console.log("Zipping extension from:", extensionFolder);
  // Ensure the ZIP extracts into a single top-level folder named `extension/`
  // so users can "Load unpacked" by selecting that folder in Chrome.
  zip.addLocalFolder(extensionFolder, "extension");
  zip.writeZip(outputFile);
  console.log(
    "\n✅ Extension successfully zipped to public/JobPilot-Extension.zip",
  );
} catch (error) {
  console.error("Error zipping extension:", error);
}
