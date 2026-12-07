import Link from "next/link";

export default function Home() {
    return (
        <div>
            <Link href="/intro">
                <h1 className="text-3xl">产品介绍</h1>
            </Link>
            <Link href="/features">
                <h1 className="text-3xl">功能入口</h1>
            </Link>
            <Link href="/courses">
                <h1 className="text-3xl">学习路径</h1>
            </Link>
        </div>
    );
}
