import {
    type NextFunction,
    type Request,
    type Response,
    Router,
} from "express";
import { provisionAuth } from "../middleware/provisionAuth";
import {
    ProvisioningError,
    ProvisioningService,
    parseProvisionRequest,
} from "../services/ProvisioningService";

function fail(error: unknown, res: Response, next: NextFunction): void {
    if (error instanceof ProvisioningError) {
        res.status(error.status).json({ error: error.message });
        return;
    }
    next(error);
}

/**
 * /api/provision - lets a trusted provisioner (GitW3) issue and revoke AaaS
 * keys for the platforms it hosts. Authenticated by AAAS_PROVISION_SECRET.
 */
export function provisionRouter(): Router {
    const router = Router();
    const service = new ProvisioningService();
    router.use("/api/provision", provisionAuth);

    // The plaintext key is returned exactly once.
    router.post(
        "/api/provision/keys",
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const key = await service.provisionKey(
                    parseProvisionRequest(req.body),
                );
                res.status(201).json(key);
            } catch (error) {
                fail(error, res, next);
            }
        },
    );

    router.post(
        "/api/provision/keys/revoke",
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                const { ename, label } = parseProvisionRequest(req.body);
                res.json({ revoked: await service.revokeKeys(ename, label) });
            } catch (error) {
                fail(error, res, next);
            }
        },
    );

    return router;
}
