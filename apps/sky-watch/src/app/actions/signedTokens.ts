import { SignJWT } from "jose"

export const getSignedTokenForScript = async (projectId: string, domain: string) => {
    const secret = new TextEncoder().encode(process.env.SCRIPT_TOKEN_JWT_SECRET);

    const token = await new SignJWT({
        projectId
    })
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject(projectId)
        .setIssuedAt()
        .setAudience(domain)
        .sign(secret)

    return token;

}