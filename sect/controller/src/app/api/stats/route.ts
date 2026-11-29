import { NextResponse } from "next/server";
import { connectDB } from "@/utils/db";
import { Connector } from "@/models/connector";
import { User } from "@/models/user";
import { Resource as ResourceModel } from "@/models/resource";
import * as policyStore from "@/utils/policyStore";
import { Network as NetworkModel } from "@/models/network";
import { Group } from "@/models/group";
import { options } from "@/app/api/auth/[...nextauth]/options";
import { getServerSession } from "next-auth/next"

export const GET = async (req: Request) => {
    try {
        
        const session = await getServerSession(options);
        const ownRole = session?.user?.role;
        if (!ownRole) {
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }
        
        await connectDB();
        const [
            noOConnectors, enabledConnectors,
            users, admins, managers,
            noofResources,
            noOfGroupPolicies, noOfUserPolicies,
            noOfNetworks, awsNetworks, OnpremNetworks,
            noOfGroups,
        ] = await Promise.all([
            Connector.countDocuments({}),
            Connector.countDocuments({ status: true }),
            User.countDocuments({ role: "member" }),
            User.countDocuments({ role: "admin" }),
            User.countDocuments({ role: "manager" }),
            ResourceModel.countDocuments({}),
            policyStore.countByType("group"),
            policyStore.countByType("user"),
            NetworkModel.countDocuments({}),
            NetworkModel.countDocuments({ location: "AWS" }),
            NetworkModel.countDocuments({ location: "On-premise" }),
            Group.countDocuments({}),
        ]);

        const stats = {
            userRole: ownRole,
            noOConnectors, enabledConnectors,
            users, admins, managers,
            noofResources,
            noOfGroupPolicies, noOfUserPolicies,
            noOfNetworks, awsNetworks, OnpremNetworks,
            noOfGroups,
        };

        return NextResponse.json({ stats });
    }
    catch (err) {
        return NextResponse.json({ error: "Invalid Request" }, { status: 400 });
    }
}