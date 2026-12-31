import { APP_LABEL, type ContainerRuntime, type ContainerSpec } from "../runtime/types.js";
import { containerName, movedContainerName } from "./paths.js";

/** The port Vite tells browsers to use for live reload. It is fixed when a container is made. */
export const PUBLIC_PORT_ENV = "TC_PUBLIC_PORT";

/**
 * Gives an app's container the port browsers use now, which changes when App
 * Toolchest moves to another port or to network mode. The environment of a
 * container can't change, so it is made again from its own settings and image,
 * with that one variable replaced. Its files are all in mounted directories.
 *
 * The old container waits under another name until the new one works. If it is
 * still there at the next start, the change was cut short, and is undone.
 */
export class PublicPort {
  constructor(
    private readonly runtime: ContainerRuntime,
    /** The port for the app of this name. */
    private readonly portOf: (name: string) => number,
    /** Tests stop here to act out a manager that dies at this point. */
    private readonly reached: (point: "renamed" | "created") => Promise<void> = () => Promise.resolve(),
  ) {}

  /** Whether the app has a container made for another port. */
  async outdated(name: string): Promise<boolean> {
    const spec = await this.own(containerName(name), name);
    return spec !== null && this.differs(spec, name);
  }

  /** Replace an outdated container, without starting the new one. Returns false if there was nothing to do. */
  async replace(name: string): Promise<boolean> {
    const current = containerName(name);
    const spec = await this.own(current, name);
    if (!spec || !this.differs(spec, name)) return false;
    await this.runtime.stop(current, 15);
    await this.runtime.rename(current, movedContainerName(name));
    await this.reached("renamed");
    try {
      // Only our own variables: Podman and the image set the others again.
      const ours = Object.entries(spec.env ?? {}).filter(([key]) => key.startsWith("TC_"));
      await this.runtime.createContainer({
        ...spec,
        name: current,
        env: { ...Object.fromEntries(ours), [PUBLIC_PORT_ENV]: String(this.portOf(name)) },
      });
    } catch (err) {
      await this.putBack(name);
      throw err;
    }
    await this.reached("created");
    return true;
  }

  /** The new container works: remove the old one. */
  async keep(name: string): Promise<void> {
    if (await this.own(movedContainerName(name), name)) await this.runtime.remove(movedContainerName(name));
  }

  /** Back to the old container, stopped. Returns false if there is none. */
  async putBack(name: string): Promise<boolean> {
    const moved = await this.own(movedContainerName(name), name);
    if (!moved) return false;
    const current = await this.own(containerName(name), name);
    if (current && current.image !== moved.image) {
      // Upgraded since: the one waiting is a leftover that could not be removed then.
      await this.runtime.remove(movedContainerName(name));
      return false;
    }
    if (current) await this.runtime.remove(containerName(name));
    await this.runtime.rename(movedContainerName(name), containerName(name));
    return true;
  }

  private differs(spec: ContainerSpec, name: string): boolean {
    return spec.env?.[PUBLIC_PORT_ENV] !== String(this.portOf(name));
  }

  /** The container if it exists. Throws if it is not this app's, before anything touches it. */
  private async own(container: string, app: string): Promise<ContainerSpec | null> {
    const spec = await this.runtime.spec(container);
    if (spec && spec.labels?.[APP_LABEL] !== app) {
      throw new Error(`Container ${container} does not belong to app "${app}"; not touching it.`);
    }
    return spec;
  }
}
