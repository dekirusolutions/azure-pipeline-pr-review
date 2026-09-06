import * as tl from "azure-pipelines-task-lib/task";

class Logger {
  private isVerbose(): boolean {
    return tl.getBoolInput("debug_log") || tl.getVariable("system.debug") === "true";
  }

  info(message: string, ...args: any[]): void {
    if (args.length > 0) {
      console.log(`[INFO] ${message}`, ...args);
    } else {
      console.log(`[INFO] ${message}`);
    }
  }

  verbose(message: string, ...args: any[]): void {
    if (this.isVerbose()) {
      if (args.length > 0) {
        console.log(`[DEBUG] ${message}`, ...args);
      } else {
        console.log(`[DEBUG] ${message}`);
      }
    }
  }

  warn(message: string): void {
    tl.warning(message);
  }

  error(message: string): void {
    tl.error(message);
  }
}

const log = new Logger();
export default log;
